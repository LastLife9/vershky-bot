import { chatName, reactionKey, reactionLabel, userName } from "./format";
import type { Chat, MessageReactionCountUpdated, MessageReactionUpdated } from "./telegram";

export interface Sender {
  id: number;
  name: string;
  username?: string;
}

function upsertSender(db: D1Database, sender: Sender, date: number): D1PreparedStatement {
  // Пише в базу лише тоді, коли ім'я змінилося: економить ліміт записів D1.
  // Наживо бот бачить лише людей і канали (повідомлень інших ботів Telegram йому не надсилає), тож новий автор — is_bot = 0.
  // Уже поставлену позначку бота не знімаємо: так лишаються ботами й звичайні акаунти, якими керує програма,
  // якщо їх позначили вручну (Telegram їх ботами не вважає).
  return db
    .prepare(
      `INSERT INTO senders (id, name, username, updated_at, is_bot) VALUES (?1, ?2, ?3, ?4, 0)
       ON CONFLICT (id) DO UPDATE SET
         name = excluded.name, username = excluded.username, updated_at = excluded.updated_at,
         is_bot = COALESCE(senders.is_bot, 0)
       WHERE senders.name IS NOT excluded.name OR senders.username IS NOT excluded.username OR senders.is_bot IS NULL`,
    )
    .bind(sender.id, sender.name, sender.username ?? null, date);
}

function upsertChat(db: D1Database, chat: Chat, date: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO chats (id, title, type, first_seen, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)
       ON CONFLICT (id) DO UPDATE SET
         title = excluded.title, type = excluded.type, updated_at = excluded.updated_at
       WHERE chats.title IS NOT excluded.title OR chats.type IS NOT excluded.type`,
    )
    .bind(chat.id, chatName(chat), chat.type, date);
}

/** Назва й колір теми форуму. Пише в базу лише тоді, коли щось змінилося. */
export interface TopicInfo {
  id: number;
  /** Без назви (наприклад, змінили лише значок) — назва в базі лишається. */
  name?: string;
  iconColor?: number;
}

function upsertTopic(db: D1Database, chatId: number, topic: TopicInfo, date: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO topics (chat_id, topic_id, name, icon_color, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (chat_id, topic_id) DO UPDATE SET
         name = excluded.name, icon_color = COALESCE(excluded.icon_color, topics.icon_color), updated_at = excluded.updated_at
       WHERE topics.name IS NOT excluded.name
          OR (excluded.icon_color IS NOT NULL AND topics.icon_color IS NOT excluded.icon_color)`,
    )
    .bind(chatId, topic.id, topic.name, topic.iconColor ?? null, date);
}

/** Тема створена чи перейменована. */
export async function recordTopic(db: D1Database, chatId: number, topic: TopicInfo, date: number): Promise<void> {
  if (!topic.name) return;
  await upsertTopic(db, chatId, topic, date).run();
}

/**
 * Запам'ятовує, хто автор повідомлення і в якій темі воно написане.
 * Повторний виклик для того самого повідомлення нічого не змінює.
 */
export async function recordMessage(
  db: D1Database,
  chat: Chat,
  messageId: number,
  author: Sender,
  date: number,
  mediaGroupId?: string,
  topicId?: number | null,
  topic?: TopicInfo | null,
): Promise<void> {
  const statements = [
    upsertChat(db, chat, date),
    upsertSender(db, author, date),
    db
      .prepare(
        `INSERT OR IGNORE INTO messages (chat_id, message_id, author_id, date, media_group_id, topic_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      )
      .bind(chat.id, messageId, author.id, date, mediaGroupId ?? null, topicId ?? null),
  ];
  // Посилання на перше повідомлення теми завжди несе початкову назву, тож назву беремо лише для невідомої теми:
  // перейменування приходять окремим службовим повідомленням (recordTopic). Колір дописуємо темам з імпорту, де його немає.
  if (topic?.name) {
    statements.push(
      db
        .prepare(
          `INSERT INTO topics (chat_id, topic_id, name, icon_color, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT (chat_id, topic_id) DO UPDATE SET icon_color = excluded.icon_color
           WHERE topics.icon_color IS NULL AND excluded.icon_color IS NOT NULL`,
        )
        .bind(chat.id, topic.id, topic.name, topic.iconColor ?? null, date),
    );
  }
  await db.batch(statements);
}

/**
 * Анонімні реакції (канали): зберігає актуальні підсумки по допису.
 * Різницю з попереднім станом тригери переносять у лічильники автора, тож повтор нічого не подвоює.
 */
export async function recordReactionCount(db: D1Database, update: MessageReactionCountUpdated): Promise<void> {
  const totals = new Map<string, number>();
  for (const { type, total_count } of update.reactions) {
    if (total_count > 0) totals.set(reactionKey(type), (totals.get(reactionKey(type)) ?? 0) + total_count);
  }
  const keys = [...totals.keys()];
  const chatId = update.chat.id;

  const placeholders = keys.map((_, i) => `?${i + 3}`).join(", ");
  const deleteRemoved = db
    .prepare(
      `DELETE FROM reaction_totals WHERE chat_id = ?1 AND message_id = ?2` +
        (keys.length > 0 ? ` AND reaction NOT IN (${placeholders})` : ""),
    )
    .bind(chatId, update.message_id, ...keys);

  const upsertCurrent = keys.map((key) =>
    db
      .prepare(
        `INSERT INTO reaction_totals (chat_id, message_id, reaction, cnt) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (chat_id, message_id, reaction) DO UPDATE SET cnt = excluded.cnt
         WHERE reaction_totals.cnt <> excluded.cnt`,
      )
      .bind(chatId, update.message_id, key, totals.get(key)),
  );

  await db.batch([deleteRemoved, ...upsertCurrent]);
}

/**
 * Зберігає поточний набір реакцій одного учасника на одному повідомленні.
 * new_reaction — це повний актуальний набір, тому зняті реакції видаляються,
 * нові додаються, а повторна доставка того самого оновлення нічого не змінює.
 */
export async function recordReaction(db: D1Database, update: MessageReactionUpdated): Promise<void> {
  let reactor: Sender;
  if (update.user) {
    if (update.user.is_bot) return;
    reactor = { id: update.user.id, name: userName(update.user), username: update.user.username };
  } else if (update.actor_chat) {
    // Реакція від імені чату (наприклад, анонімний адмін).
    reactor = { id: update.actor_chat.id, name: chatName(update.actor_chat), username: update.actor_chat.username };
  } else {
    return;
  }

  const chatId = update.chat.id;
  const keys = [...new Set(update.new_reaction.map(reactionKey))];

  const placeholders = keys.map((_, i) => `?${i + 4}`).join(", ");
  const deleteRemoved = db
    .prepare(
      `DELETE FROM reactions WHERE chat_id = ?1 AND message_id = ?2 AND reactor_id = ?3` +
        (keys.length > 0 ? ` AND reaction NOT IN (${placeholders})` : ""),
    )
    .bind(chatId, update.message_id, reactor.id, ...keys);

  const insertCurrent = keys.map((key) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO reactions (chat_id, message_id, reactor_id, reaction, date)
         VALUES (?1, ?2, ?3, ?4, ?5)`,
      )
      .bind(chatId, update.message_id, reactor.id, key, update.date),
  );

  await db.batch([upsertSender(db, reactor, update.date), deleteRemoved, ...insertCurrent]);
}

/** Учасник сам вийшов з групи — для нагороди «Лівнути з бесіди». */
export async function recordLeave(db: D1Database, chat: Chat, user: Sender, date: number): Promise<void> {
  await db.batch([
    upsertChat(db, chat, date),
    upsertSender(db, user, date),
    db.prepare(`INSERT OR IGNORE INTO leaves (chat_id, user_id, date) VALUES (?1, ?2, ?3)`).bind(chat.id, user.id, date),
  ]);
}

/** Учасник зайшов у групу — для нагороди «Блудний вершок». */
export async function recordJoin(db: D1Database, chat: Chat, user: Sender, date: number): Promise<void> {
  await db.batch([
    upsertChat(db, chat, date),
    upsertSender(db, user, date),
    db.prepare(`INSERT OR IGNORE INTO joins (chat_id, user_id, date) VALUES (?1, ?2, ?3)`).bind(chat.id, user.id, date),
  ]);
}

/**
 * Звичайна група стала супергрупою й отримала новий id.
 * Переносимо статистику на новий id, складаючи лічильники, якщо там уже щось є.
 */
export async function migrateChat(db: D1Database, oldChatId: number, newChatId: number): Promise<void> {
  await db.batch([
    db.prepare(`UPDATE OR IGNORE messages SET chat_id = ?2 WHERE chat_id = ?1`).bind(oldChatId, newChatId),
    db.prepare(`DELETE FROM messages WHERE chat_id = ?1`).bind(oldChatId),
    db.prepare(`UPDATE OR IGNORE reactions SET chat_id = ?2 WHERE chat_id = ?1`).bind(oldChatId, newChatId),
    db.prepare(`DELETE FROM reactions WHERE chat_id = ?1`).bind(oldChatId),
    db
      .prepare(
        `INSERT INTO message_counts (chat_id, author_id, cnt)
         SELECT ?2, author_id, cnt FROM message_counts WHERE chat_id = ?1
         ON CONFLICT (chat_id, author_id) DO UPDATE SET cnt = cnt + excluded.cnt`,
      )
      .bind(oldChatId, newChatId),
    db.prepare(`DELETE FROM message_counts WHERE chat_id = ?1`).bind(oldChatId),
    db
      .prepare(
        `INSERT INTO reaction_counts (chat_id, author_id, reaction, cnt)
         SELECT ?2, author_id, reaction, cnt FROM reaction_counts WHERE chat_id = ?1
         ON CONFLICT (chat_id, author_id, reaction) DO UPDATE SET cnt = cnt + excluded.cnt`,
      )
      .bind(oldChatId, newChatId),
    db.prepare(`DELETE FROM reaction_counts WHERE chat_id = ?1`).bind(oldChatId),
    db
      .prepare(
        `INSERT INTO day_messages (chat_id, day, author_id, cnt)
         SELECT ?2, day, author_id, cnt FROM day_messages WHERE chat_id = ?1
         ON CONFLICT (chat_id, day, author_id) DO UPDATE SET cnt = cnt + excluded.cnt`,
      )
      .bind(oldChatId, newChatId),
    db.prepare(`DELETE FROM day_messages WHERE chat_id = ?1`).bind(oldChatId),
    db
      .prepare(
        `INSERT INTO day_reactions (chat_id, day, author_id, reaction, cnt)
         SELECT ?2, day, author_id, reaction, cnt FROM day_reactions WHERE chat_id = ?1
         ON CONFLICT (chat_id, day, author_id, reaction) DO UPDATE SET cnt = cnt + excluded.cnt`,
      )
      .bind(oldChatId, newChatId),
    db.prepare(`DELETE FROM day_reactions WHERE chat_id = ?1`).bind(oldChatId),
    // Повідомлення вже перенесені, тож видалення старих підсумків не зачепить денні лічильники.
    db.prepare(`UPDATE OR IGNORE reaction_totals SET chat_id = ?2 WHERE chat_id = ?1`).bind(oldChatId, newChatId),
    db.prepare(`DELETE FROM reaction_totals WHERE chat_id = ?1`).bind(oldChatId),
    db
      .prepare(
        `INSERT INTO day_topics (chat_id, day, topic_id, author_id, cnt)
         SELECT ?2, day, topic_id, author_id, cnt FROM day_topics WHERE chat_id = ?1
         ON CONFLICT (chat_id, day, topic_id, author_id) DO UPDATE SET cnt = cnt + excluded.cnt`,
      )
      .bind(oldChatId, newChatId),
    db.prepare(`DELETE FROM day_topics WHERE chat_id = ?1`).bind(oldChatId),
    db.prepare(`UPDATE OR IGNORE topics SET chat_id = ?2 WHERE chat_id = ?1`).bind(oldChatId, newChatId),
    db.prepare(`DELETE FROM topics WHERE chat_id = ?1`).bind(oldChatId),
    db.prepare(`UPDATE OR IGNORE leaves SET chat_id = ?2 WHERE chat_id = ?1`).bind(oldChatId, newChatId),
    db.prepare(`DELETE FROM leaves WHERE chat_id = ?1`).bind(oldChatId),
    db
      .prepare(
        `INSERT INTO fire_pairs (chat_id, author_id, reactor_id, first_date)
         SELECT ?2, author_id, reactor_id, first_date FROM fire_pairs WHERE chat_id = ?1
         ON CONFLICT (chat_id, author_id, reactor_id) DO UPDATE SET first_date = MIN(fire_pairs.first_date, excluded.first_date)`,
      )
      .bind(oldChatId, newChatId),
    db.prepare(`DELETE FROM fire_pairs WHERE chat_id = ?1`).bind(oldChatId),
    db
      .prepare(
        `INSERT INTO day_given (chat_id, day, reactor_id, reaction, cnt)
         SELECT ?2, day, reactor_id, reaction, cnt FROM day_given WHERE chat_id = ?1
         ON CONFLICT (chat_id, day, reactor_id, reaction) DO UPDATE SET cnt = cnt + excluded.cnt`,
      )
      .bind(oldChatId, newChatId),
    db.prepare(`DELETE FROM day_given WHERE chat_id = ?1`).bind(oldChatId),
    db.prepare(`UPDATE OR IGNORE given_import SET chat_id = ?2 WHERE chat_id = ?1`).bind(oldChatId, newChatId),
    db.prepare(`DELETE FROM given_import WHERE chat_id = ?1`).bind(oldChatId),
    db.prepare(`UPDATE OR IGNORE joins SET chat_id = ?2 WHERE chat_id = ?1`).bind(oldChatId, newChatId),
    db.prepare(`DELETE FROM joins WHERE chat_id = ?1`).bind(oldChatId),
    db.prepare(`DELETE FROM scan_state WHERE chat_id IN (?1, ?2)`).bind(oldChatId, newChatId),
    db.prepare(`UPDATE OR IGNORE awards SET chat_id = ?2 WHERE chat_id = ?1`).bind(oldChatId, newChatId),
    db.prepare(`DELETE FROM awards WHERE chat_id = ?1`).bind(oldChatId),
    db.prepare(`DELETE FROM stats_cache WHERE chat_id IN (?1, ?2)`).bind(oldChatId, newChatId),
    db
      .prepare(
        `INSERT OR IGNORE INTO chats (id, title, type, first_seen, updated_at)
         SELECT ?2, title, 'supergroup', first_seen, updated_at FROM chats WHERE id = ?1`,
      )
      .bind(oldChatId, newChatId),
    db.prepare(`DELETE FROM chats WHERE id = ?1`).bind(oldChatId),
  ]);
}

export interface AuthorStats {
  id: number;
  name: string;
  messages: number;
  reactionsTotal: number;
  /** [емодзі, кількість], від найчастішої. */
  reactions: Array<[string, number]>;
}

export interface ChatStats {
  authors: AuthorStats[];
  /** Дата найстарішого повідомлення, яке бачив бот. */
  since: number | null;
}

/** Читає лише готові лічильники: кількість прочитаних рядків не залежить від довжини історії. */
export async function loadChatStats(db: D1Database, chatId: number): Promise<ChatStats> {
  const [messageRows, reactionRows, firstRows] = await db.batch([
    db
      .prepare(
        `SELECT mc.author_id AS id, mc.cnt AS cnt, s.name AS name
         FROM message_counts mc LEFT JOIN senders s ON s.id = mc.author_id
         WHERE mc.chat_id = ?1 AND mc.cnt > 0 AND s.is_bot IS NOT 1`,
      )
      .bind(chatId),
    db
      .prepare(
        `SELECT rc.author_id AS id, rc.reaction AS reaction, rc.cnt AS cnt, s.name AS name
         FROM reaction_counts rc LEFT JOIN senders s ON s.id = rc.author_id
         WHERE rc.chat_id = ?1 AND rc.cnt > 0 AND s.is_bot IS NOT 1`,
      )
      .bind(chatId),
    db.prepare(`SELECT date FROM messages WHERE chat_id = ?1 ORDER BY message_id LIMIT 1`).bind(chatId),
  ]);

  type Acc = { id: number; name: string; messages: number; reactions: Map<string, number> };
  const byAuthor = new Map<number, Acc>();
  const get = (id: number, name: string | null): Acc => {
    let acc = byAuthor.get(id);
    if (!acc) {
      acc = { id, name: name ?? String(id), messages: 0, reactions: new Map() };
      byAuthor.set(id, acc);
    }
    return acc;
  };

  for (const row of messageRows.results as Array<{ id: number; cnt: number; name: string | null }>) {
    get(row.id, row.name).messages = row.cnt;
  }
  for (const row of reactionRows.results as Array<{
    id: number;
    reaction: string;
    cnt: number;
    name: string | null;
  }>) {
    const acc = get(row.id, row.name);
    const label = reactionLabel(row.reaction);
    acc.reactions.set(label, (acc.reactions.get(label) ?? 0) + row.cnt);
  }

  const authors: AuthorStats[] = [...byAuthor.values()].map((acc) => {
    const reactions = [...acc.reactions.entries()].sort((a, b) => b[1] - a[1]);
    return {
      id: acc.id,
      name: acc.name,
      messages: acc.messages,
      reactionsTotal: reactions.reduce((sum, [, n]) => sum + n, 0),
      reactions,
    };
  });
  authors.sort(
    (a, b) => b.messages - a.messages || b.reactionsTotal - a.reactionsTotal || a.name.localeCompare(b.name),
  );

  const first = (firstRows.results as Array<{ date: number }>)[0];
  return { authors, since: first ? first.date : null };
}
