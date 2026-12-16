import {
  loadChatStats,
  migrateChat,
  recordJoin,
  recordLeave,
  recordMessage,
  recordReaction,
  recordReactionCount,
  recordTopic,
  type AuthorStats,
  type Sender,
} from "./db";
import {
  chatName,
  escapeHtml,
  formatDate,
  messagesText,
  reactionsText,
  signatureAuthorId,
  userName,
} from "./format";
import type { Message, Update, User, WebhookReply } from "./telegram";

export interface Env {
  DB: D1Database;
  WEBHOOK_SECRET: string;
  BOT_USERNAME?: string;
  /** "false" — відповідати на команди; будь-що інше — мовчати. */
  SILENT?: string;
  /** Токен бота (секрет) — лише для Mini App: перевірка підпису і членства в групі. */
  BOT_TOKEN?: string;
  /** Група, статистику якої показує Mini App, наприклад "-1001453199683". */
  GROUP_ID?: string;
  /** Хто відкриває Mini App: "members" (або не задано) — усі учасники групи; "users" — лише люди з APP_USERS. */
  APP_ACCESS?: string;
  /** Секрет: Telegram ID через кому, яким дозволено відкривати Mini App у режимі "users". Не зберігається в репозиторії. */
  APP_USERS?: string;
  /** Адреса Bot API; змінюється лише для локальних тестів. */
  TELEGRAM_API?: string;
  /** Скільки мілісекунд Mini App бере статистику з кешу (типово 60000; у тестах 0). */
  STATS_CACHE_MS?: string;
  /** Через скільки секунд після повідомлення його переглядають для нагород (типово 43200; у тестах 0). */
  SCAN_LAG_S?: string;
}

const COMMANDS = new Set(["start", "help", "stats", "me"]);
const MAX_AUTHORS_SHOWN = 30;
const MAX_REACTIONS_SHOWN = 10;

// Службові повідомлення (хтось увійшов, закріпив повідомлення тощо) не рахуються.
const SERVICE_FIELDS = [
  "new_chat_members", "left_chat_member", "new_chat_title", "new_chat_photo", "delete_chat_photo",
  "group_chat_created", "supergroup_chat_created", "channel_chat_created",
  "message_auto_delete_timer_changed", "migrate_to_chat_id", "migrate_from_chat_id", "pinned_message",
  "successful_payment", "refunded_payment", "users_shared", "chat_shared", "connected_website",
  "write_access_allowed", "proximity_alert_triggered", "boost_added", "chat_background_set",
  "forum_topic_created", "forum_topic_edited", "forum_topic_closed", "forum_topic_reopened",
  "general_forum_topic_hidden", "general_forum_topic_unhidden", "giveaway_created", "giveaway_completed",
  "video_chat_scheduled", "video_chat_started", "video_chat_ended", "video_chat_participants_invited",
  "web_app_data", "gift", "unique_gift", "paid_message_price_changed", "checklist_tasks_done",
  "checklist_tasks_added", "direct_message_price_changed",
];

const HELP_TEXT = [
  "Я рахую статистику групи: хто скільки повідомлень написав і які реакції отримав.",
  "",
  "/stats — статистика всіх учасників",
  "/me — ваша статистика",
  "",
  "Щоб я бачив повідомлення й реакції, додайте мене в групу і зробіть адміністратором (права можна не давати).",
  "Рахую з моменту, коли мене додали. Тексти повідомлень не зберігаю — лише хто і коли написав.",
  "Реакції на власні повідомлення не враховуються.",
].join("\n");

const NO_DATA_TEXT =
  "Поки що немає даних. Я рахую повідомлення з моменту, коли мене додали в групу і зробили адміністратором.";

/** Обробляє одне оновлення. Повертає відповідь, яку Telegram надішле в чат, або null. */
export async function handleUpdate(update: Update, env: Env): Promise<WebhookReply | null> {
  if (update.message) return handleMessage(update.message, env);
  if (update.channel_post) {
    await handleChannelPost(update.channel_post, env);
  } else if (update.message_reaction && isGroupChat(update.message_reaction.chat.type)) {
    // Групи: відомо, хто саме поставив реакцію.
    await recordReaction(env.DB, update.message_reaction);
  } else if (update.message_reaction_count && update.message_reaction_count.chat.type === "channel") {
    // Канали: реакції анонімні, відомі лише підсумки по допису.
    await recordReactionCount(env.DB, update.message_reaction_count);
  }
  return null;
}

/** Допис у каналі: лише записуємо автора, у канал бот нічого не пише. */
async function handleChannelPost(post: Message, env: Env): Promise<void> {
  if (post.chat.type !== "channel" || isServiceMessage(post)) return;
  await recordMessage(env.DB, post.chat, post.message_id, channelPostAuthor(post), post.date, post.media_group_id);
}

/**
 * Автор допису в каналі. Telegram не повідомляє акаунт автора, лише підпис,
 * і то якщо в налаштуваннях каналу увімкнено «Підписувати повідомлення».
 * Без підпису всі дописи зараховуються самому каналу.
 */
function channelPostAuthor(post: Message): Sender {
  if (post.from && !post.from.is_bot) {
    return { id: post.from.id, name: userName(post.from), username: post.from.username };
  }
  const signature = post.author_signature?.trim();
  if (signature) return { id: signatureAuthorId(signature), name: signature };
  const channel = post.sender_chat ?? post.chat;
  return { id: channel.id, name: chatName(channel), username: channel.username };
}

async function handleMessage(msg: Message, env: Env): Promise<WebhookReply | null> {
  const inGroup = isGroupChat(msg.chat.type);

  const command = parseCommand(msg, env.BOT_USERNAME ?? "");
  if (command) {
    // У тихому режимі відповідь однаково не надсилається, тож і статистику для неї не читаємо.
    if (env.SILENT !== "false") return null;
    return reply(msg, await runCommand(command, msg, env, inGroup));
  }

  if (!inGroup) return null;

  if (typeof msg.migrate_to_chat_id === "number") {
    await migrateChat(env.DB, msg.chat.id, msg.migrate_to_chat_id);
    return null;
  }

  // Створення й перейменування теми — службові повідомлення: їх не рахуємо, лише запам'ятовуємо назву.
  if (msg.forum_topic_created || msg.forum_topic_edited) {
    const topicId = topicOf(msg);
    const info = msg.forum_topic_created ?? msg.forum_topic_edited;
    if (topicId !== null && info) {
      const color = msg.forum_topic_created?.icon_color;
      await recordTopic(env.DB, msg.chat.id, { id: topicId, name: info.name, iconColor: color }, msg.date);
    }
    return null;
  }

  // Хтось вийшов з групи. Рахуємо лише тих, хто вийшов сам: коли учасника видаляє адмін, from — це адмін.
  const left = msg.left_chat_member as User | undefined;
  if (left) {
    if (!left.is_bot && msg.from?.id === left.id) {
      await recordLeave(env.DB, msg.chat, { id: left.id, name: userName(left), username: left.username }, msg.date);
    }
    return null;
  }

  // Хтось зайшов у групу (сам чи його додали) — для нагороди «Блудний вершок». Як повідомлення не рахується.
  const joined = msg.new_chat_members as User[] | undefined;
  if (Array.isArray(joined)) {
    for (const u of joined) {
      if (!u.is_bot) await recordJoin(env.DB, msg.chat, { id: u.id, name: userName(u), username: u.username }, msg.date);
    }
    return null;
  }

  // Автоматичні пересилання з прив'язаного каналу — це пости каналу, а не повідомлення учасників.
  if (msg.is_automatic_forward || isServiceMessage(msg)) return null;

  const author = messageAuthor(msg);
  if (!author) return null;

  const topicId = topicOf(msg);
  // Повідомлення теми, яке ні на що не відповідає, посилається на її перше повідомлення з назвою.
  const created = msg.reply_to_message?.forum_topic_created;
  const topic = topicId !== null && created ? { id: topicId, name: created.name, iconColor: created.icon_color } : null;
  await recordMessage(env.DB, msg.chat, msg.message_id, author, msg.date, msg.media_group_id, topicId, topic);
  return null;
}

/** Номер «Загальної» теми форуму: у Bot API повідомлення в ній не мають message_thread_id. */
const GENERAL_TOPIC = 1;

/** Тема форуму, у якій написано повідомлення; null — група без тем. */
function topicOf(msg: Message): number | null {
  if (msg.is_topic_message && msg.message_thread_id) return msg.message_thread_id;
  if (msg.forum_topic_created) return msg.message_thread_id ?? msg.message_id;
  return msg.chat.is_forum ? GENERAL_TOPIC : null;
}

async function runCommand(command: string, msg: Message, env: Env, inGroup: boolean): Promise<string> {
  if (command === "start" || command === "help") return HELP_TEXT;
  if (!inGroup) return "Ця команда працює в групі, де я рахую статистику.";

  const stats = await loadChatStats(env.DB, msg.chat.id);
  if (command === "stats") return formatChatStats(stats.authors, stats.since);

  const me = messageAuthor(msg);
  return formatMyStats(stats.authors, me);
}

function formatChatStats(authors: AuthorStats[], since: number | null): string {
  if (authors.length === 0) return NO_DATA_TEXT;

  const lines = ["📊 <b>Статистика групи</b>"];
  if (since !== null) lines.push(`<i>рахую з ${formatDate(since)}</i>`);
  lines.push("");

  authors.slice(0, MAX_AUTHORS_SHOWN).forEach((a, i) => {
    lines.push(
      `${i + 1}. <b>${escapeHtml(a.name)}</b> — ${messagesText(a.messages)} · ${reactionsText(a.reactionsTotal)}`,
    );
    if (a.reactions.length > 0) lines.push(`      ${formatReactions(a.reactions)}`);
  });
  if (authors.length > MAX_AUTHORS_SHOWN) lines.push(`… і ще ${authors.length - MAX_AUTHORS_SHOWN}`);

  return lines.join("\n");
}

function formatMyStats(authors: AuthorStats[], me: Sender | null): string {
  const index = me ? authors.findIndex((a) => a.id === me.id) : -1;
  if (!me || index === -1) {
    return "Поки що у статистиці немає ваших повідомлень. Я рахую з моменту, коли мене додали в групу.";
  }

  const a = authors[index];
  const lines = [
    `👤 <b>${escapeHtml(a.name)}</b>`,
    `Повідомлень: ${a.messages} (місце ${index + 1} з ${authors.length})`,
    `Отримано реакцій: ${a.reactionsTotal}`,
  ];
  if (a.reactions.length > 0) lines.push(formatReactions(a.reactions));
  return lines.join("\n");
}

function formatReactions(reactions: Array<[string, number]>): string {
  const shown = reactions.slice(0, MAX_REACTIONS_SHOWN).map(([label, n]) => `${label} ${n}`);
  if (reactions.length > MAX_REACTIONS_SHOWN) shown.push("…");
  return shown.join(" · ");
}

function reply(msg: Message, text: string): WebhookReply {
  const answer: WebhookReply = {
    method: "sendMessage",
    chat_id: msg.chat.id,
    text,
    parse_mode: "HTML",
    reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
    link_preview_options: { is_disabled: true },
  };
  if (msg.is_topic_message && msg.message_thread_id) answer.message_thread_id = msg.message_thread_id;
  return answer;
}

/** Повертає назву команди, якщо повідомлення — команда саме цьому боту. */
function parseCommand(msg: Message, botUsername: string): string | null {
  const entity = msg.entities?.[0];
  if (!msg.text || !entity || entity.type !== "bot_command" || entity.offset !== 0) return null;

  const [name, target] = msg.text.slice(1, entity.length).split("@");
  if (target && botUsername && target.toLowerCase() !== botUsername.toLowerCase()) return null;

  const command = name.toLowerCase();
  return COMMANDS.has(command) ? command : null;
}

/** Від чийого імені повідомлення. Анонімні адміни та пости від імені каналу мають sender_chat. */
function messageAuthor(msg: Message): Sender | null {
  if (msg.sender_chat) {
    return { id: msg.sender_chat.id, name: chatName(msg.sender_chat), username: msg.sender_chat.username };
  }
  if (msg.from && !msg.from.is_bot) {
    return { id: msg.from.id, name: userName(msg.from), username: msg.from.username };
  }
  return null;
}

function isServiceMessage(msg: Message): boolean {
  return SERVICE_FIELDS.some((field) => msg[field] !== undefined);
}

function isGroupChat(type: string): boolean {
  return type === "group" || type === "supergroup";
}
