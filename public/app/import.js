// Розбір експорту історії з Telegram Desktop (формат JSON) для імпорту в статистику.
// Працює в браузері (Mini App) і в Node (scripts/smoke-app.mjs). На сервер ідуть лише id, дати, автори й реакції.

/** id учасника з поля from_id: "user123" → 123, "channel123" → -100123, "chat123" → -123. */
export function authorId(fromId) {
  const m = /^(user|channel|chat)(\d+)$/.exec(String(fromId ?? ""));
  if (!m) return null;
  const n = Number(m[2]);
  if (!Number.isSafeInteger(n)) return null;
  if (m[1] === "user") return n;
  return m[1] === "channel" ? -(1e12 + n) : -n;
}

/** id чату в експорті записано без «-100»: група -1001453199683 → 1453199683. */
function bareId(groupId) {
  return groupId <= -1e12 ? -groupId - 1e12 : -groupId;
}

function findChat(data, groupId) {
  const bare = bareId(groupId);
  const chats = Array.isArray(data?.messages) ? [data] : Array.isArray(data?.chats?.list) ? data.chats.list : [];
  return { chat: chats.find((c) => Number(c?.id) === bare) ?? null, title: chats.length === 1 ? chats[0]?.name ?? null : null };
}

/** Ключ реакції — такий самий, як у живих оновленнях Bot API (емодзі без U+FE0F). */
function reactionKey(r) {
  if (r?.type === "emoji" && typeof r.emoji === "string") return r.emoji.replace(/️/g, "");
  if (r?.type === "custom_emoji") return `custom:${r.document_id ?? "?"}`;
  if (r?.type === "paid") return "paid";
  return null;
}

const hasMedia = (m) => Boolean(m.photo || m.file || m.media_type);

/** «Загальна» тема форуму має номер 1, як у Bot API. */
const GENERAL_TOPIC = 1;
/**
 * Тема, створена раніше за початок експорту: її службового повідомлення у файлі немає, але повідомлення теми однаково
 * відповідають на нього. Відсутнє повідомлення, на яке веде стільки ланцюжків, вважаємо темою (а не старим повідомленням,
 * на яке кілька разів відповіли).
 */
const MIN_TOPIC_REFS = 20;

/**
 * Теми форуму. В експорті тема — це службове повідомлення topic_created (його id = номер теми),
 * а повідомлення теми відповідають або на нього, або на інше повідомлення тієї ж теми.
 * Повертає { names: Map(тема → назва), colors: Map(тема → колір), topicOf(id) → тема | null }; без тем у чаті topicOf завжди дає null.
 */
function forumTopics(messages) {
  const names = new Map();
  const colors = new Map();
  const replyTo = new Map();
  const known = new Set();
  let edits = 0;
  for (const m of messages) {
    if (!Number.isSafeInteger(m?.id)) continue;
    known.add(m.id);
    if (m.type === "service" && m.action === "topic_edit") edits++;
    if (m.type === "service" && m.action === "topic_created" && typeof m.title === "string" && m.title.trim()) {
      names.set(m.id, m.title.trim().slice(0, 128));
      if (Number.isSafeInteger(m.icon_color)) colors.set(m.id, m.icon_color);
    }
    // Відповідь на повідомлення з іншого чату теми не визначає.
    if (Number.isSafeInteger(m.reply_to_message_id) && m.reply_to_peer_id === undefined) replyTo.set(m.id, m.reply_to_message_id);
  }
  const memo = new Map();
  // Куди веде ланцюжок відповідей і скільки ланцюжків веде до кожного відсутнього у файлі повідомлення.
  const endMemo = new Map();
  const chainEnd = (id) => {
    const path = [];
    let cur = id;
    for (let step = 0; step < 1000 && !endMemo.has(cur); step++) {
      const next = replyTo.get(cur);
      if (next === undefined) break;
      path.push(cur);
      cur = next;
    }
    const end = endMemo.get(cur) ?? cur;
    for (const p of path) endMemo.set(p, end);
    return end;
  };
  const refs = new Map();
  for (const m of messages) {
    if (!Number.isSafeInteger(m?.id)) continue;
    const end = chainEnd(m.id);
    if (!known.has(end)) refs.set(end, (refs.get(end) ?? 0) + 1);
  }
  const oldTopics = new Set([...refs].filter(([, n]) => n >= MIN_TOPIC_REFS).map(([id]) => id));
  const forum = names.size > 0 || edits > 0;
  // Перейменування: вони йдуть у файлі за часом, тож лишається остання назва.
  for (const m of messages) {
    if (m?.type === "service" && m.action === "topic_edit" && typeof m.new_title === "string" && m.new_title.trim()) {
      const topic = topicOf(m.id);
      if (topic !== null && topic !== GENERAL_TOPIC) names.set(topic, m.new_title.trim().slice(0, 128));
    }
  }
  function topicOf(id) {
    if (!forum) return null;
    const path = [];
    let cur = id;
    let result = null;
    for (let step = 0; step < 1000; step++) {
      if (names.has(cur)) { result = cur; break; }
      if (memo.has(cur)) { result = memo.get(cur); break; }
      path.push(cur);
      const next = replyTo.get(cur);
      if (next === undefined) {
        // Ланцюжок дійшов до повідомлення без відповіді — це «Загальна»; до теми, створеної до експорту, — ця тема;
        // до видаленого чи старого повідомлення — тема невідома.
        result = known.has(cur) ? GENERAL_TOPIC : oldTopics.has(cur) ? cur : null;
        break;
      }
      cur = next;
    }
    for (const p of path) memo.set(p, result);
    return result;
  }
  return { names, colors, topicOf, oldTopics };
}

/**
 * Повертає { error } або підсумок експорту:
 * { title, from, to, minId, maxId, messages: [[id, дата, автор, альбом, тема]], reactions: [[id, реакція, кількість]],
 *   senders: Map(id → ім'я), authors: [[ім'я, повідомлень]], topics: [[тема, назва, колір або null]], posts, reactionsTotal,
 *   leaves: [[хто сам вийшов, дата]], fires: [[автор, хто поставив 🔥, дата]], bots: [[id, ім'я]],
 *   given: [[повідомлення, хто поставив, реакція, дата]], joins: [[хто зайшов, дата]], oldTopics: [теми, створені до експорту] }
 * Повідомлення ботів пропускаються.
 */
export function parseExport(data, groupId) {
  const { chat, title } = findChat(data, groupId);
  if (!chat) return { error: "wrong_chat", title };

  const messages = [];
  const reactions = [];
  const senders = new Map();
  const posts = new Map();
  const forum = forumTopics(chat.messages);
  const leaves = [];
  const leavers = new Map();
  const fires = new Map();
  const given = [];
  const joins = [];
  let prev = null;
  let reactionsTotal = 0;

  // Боти: позначки в експорті немає, але повідомлення з кнопками від себе надсилає лише бот
  // (повідомлення через інлайн-бота мають via_bot, переслані — forwarded_from).
  const bots = new Map();
  for (const m of chat.messages) {
    if (m?.type !== "message" || !Array.isArray(m.inline_bot_buttons) || m.inline_bot_buttons.length === 0) continue;
    if (m.via_bot || m.forwarded_from) continue;
    const id = authorId(m.from_id);
    if (id !== null && id > 0) bots.set(id, (typeof m.from === "string" && m.from.trim()) || "Бот");
  }

  // Імена учасників — щоб знайти, кого додали в групу (в експорті додані записані лише іменами).
  const byName = new Map();
  for (const m of chat.messages) {
    const id = m?.type === "message" ? authorId(m.from_id) : null;
    if (id !== null && id > 0 && typeof m.from === "string" && m.from.trim()) {
      const name = m.from.trim();
      byName.set(name, byName.has(name) && byName.get(name) !== id ? null : id);
    }
  }

  for (const m of chat.messages) {
    // Хтось зайшов у групу: сам за посиланням або його додали. Для нагороди «Блудний вершок».
    if (m?.type === "service" && (m.action === "invite_members" || m.action === "join_group_by_link")) {
      const date = Number(m.date_unixtime) || Math.floor(Date.parse(m.date) / 1000);
      const who = m.action === "join_group_by_link" ? [authorId(m.actor_id)]
        : (Array.isArray(m.members) ? m.members : []).map((n) =>
          typeof n === "string" && n === m.actor ? authorId(m.actor_id) : typeof n === "string" ? byName.get(n.trim()) ?? null : null);
      for (const user of who) if (user !== null && user > 0 && !bots.has(user) && Number.isSafeInteger(date)) joins.push([user, date]);
      continue;
    }
    // Хтось сам вийшов з групи: в експорті це remove_members, де виключений — сам автор дії
    // (коли видаляє адмін, автор дії — адмін). Для нагороди «Лівнути з бесіди».
    if (m?.type === "service" && m.action === "remove_members" && Array.isArray(m.members) &&
        m.members.length === 1 && typeof m.actor === "string" && m.members[0] === m.actor) {
      const user = authorId(m.actor_id);
      const date = Number(m.date_unixtime) || Math.floor(Date.parse(m.date) / 1000);
      if (user !== null && user > 0 && !bots.has(user) && Number.isSafeInteger(date)) {
        leaves.push([user, date]);
        leavers.set(user, m.actor.trim() || "Видалений акаунт");
      }
      continue;
    }
    if (m?.type !== "message" || !Number.isSafeInteger(m.id)) continue;
    const author = authorId(m.from_id);
    const date = Number(m.date_unixtime) || Math.floor(Date.parse(m.date) / 1000);
    if (author === null || bots.has(author) || !Number.isSafeInteger(date)) continue;
    senders.set(author, (typeof m.from === "string" && m.from.trim()) || "Видалений акаунт");

    // В експорті немає media_group_id: альбом — це кілька медіа від одного автора з однаковим часом.
    const record = [m.id, date, author, null, forum.topicOf(m.id)];
    const media = hasMedia(m);
    if (media && prev && prev.media && prev.author === author && prev.date === date) {
      prev.record[3] ??= `import:${prev.record[0]}`;
      record[3] = prev.record[3];
    } else {
      posts.set(author, (posts.get(author) ?? 0) + 1);
    }
    messages.push(record);
    prev = { record, author, date, media };

    const byKey = new Map();
    for (const r of Array.isArray(m.reactions) ? m.reactions : []) {
      const key = reactionKey(r);
      let cnt = Number(r.count) || 0;
      // Реакції на власні повідомлення не рахуються (видно лише серед останніх, хто реагував).
      if (Array.isArray(r.recent) && r.recent.some((x) => x?.from_id === m.from_id)) cnt -= 1;
      if (key && cnt > 0) byKey.set(key, (byKey.get(key) ?? 0) + cnt);
      // Хто ставив (лише останні до трьох): для «Поставили», «хто ставив» і «Сам собі вершок».
      if (key && Array.isArray(r.recent)) {
        for (const x of r.recent) {
          const reactor = authorId(x?.from_id);
          if (reactor === null || reactor <= 0 || bots.has(reactor)) continue;
          const when = Number(x.date_unixtime) || Math.floor(Date.parse(x.date) / 1000) || date;
          given.push([m.id, reactor, key, Number.isSafeInteger(when) ? when : date]);
        }
      }
      // Хто саме поставив 🔥, видно лише серед останніх: для нагороди «Вогники від усіх».
      if (key === "🔥" && author > 0 && Array.isArray(r.recent)) {
        for (const x of r.recent) {
          const reactor = authorId(x?.from_id);
          if (reactor === null || reactor <= 0 || reactor === author || bots.has(reactor)) continue;
          const when = Number(x.date_unixtime) || Math.floor(Date.parse(x.date) / 1000) || date;
          const pair = `${author}:${reactor}`;
          const old = fires.get(pair);
          if (!old || when < old[2]) fires.set(pair, [author, reactor, when]);
        }
      }
    }
    for (const [key, cnt] of byKey) {
      reactions.push([m.id, key, cnt]);
      reactionsTotal += cnt;
    }
  }

  const dates = messages.map((m) => m[1]);
  const ids = messages.map((m) => m[0]);
  return {
    title: chat.name ?? title,
    from: dates.length ? dates.reduce((a, b) => Math.min(a, b)) : null,
    to: dates.length ? dates.reduce((a, b) => Math.max(a, b)) : null,
    minId: ids.length ? ids.reduce((a, b) => Math.min(a, b)) : null,
    maxId: ids.length ? ids.reduce((a, b) => Math.max(a, b)) : null,
    messages,
    reactions,
    senders,
    authors: [...posts.entries()].map(([id, n]) => [senders.get(id), n]).sort((a, b) => b[1] - a[1]),
    topics: [...forum.names.entries()].map(([id, name]) => [id, name, forum.colors.get(id) ?? null]),
    posts: [...posts.values()].reduce((a, b) => a + b, 0),
    reactionsTotal,
    leaves,
    leavers,
    fires: [...fires.values()],
    given,
    joins,
    oldTopics: [...forum.oldTopics],
    bots: [...bots].map(([id, name]) => [id, name.slice(0, 200)]),
  };
}

/** Ділить підсумок на запити до /api/import. Альбом не розривається між частинами; теми, виходи, входи, вогники й боти — у першій частині. */
export function* chunks(parsed, size = 400) {
  const reactionsById = new Map();
  for (const r of parsed.reactions) {
    if (!reactionsById.has(r[0])) reactionsById.set(r[0], []);
    reactionsById.get(r[0]).push(r);
  }
  const givenById = new Map();
  for (const g of parsed.given ?? []) {
    if (!givenById.has(g[0])) givenById.set(g[0], []);
    givenById.get(g[0]).push(g);
  }
  let i = 0;
  while (i < parsed.messages.length) {
    let end = Math.min(i + size, parsed.messages.length);
    while (end < parsed.messages.length && end > i + 1 && parsed.messages[end][3] !== null &&
      parsed.messages[end][3] === parsed.messages[end - 1][3]) end--;
    const messages = parsed.messages.slice(i, end);
    const authors = new Set(messages.map((m) => m[2]));
    const first = i === 0;
    const senders = [...authors].map((id) => [id, parsed.senders.get(id).slice(0, 200)]);
    if (first) for (const [id, name] of parsed.leavers ?? []) if (!authors.has(id)) senders.push([id, name.slice(0, 200)]);
    yield {
      messages,
      reactions: messages.flatMap((m) => reactionsById.get(m[0]) ?? []),
      senders,
      // Теми, виходи, вогники й боти потрібні базі один раз: надсилаємо їх лише з першою частиною.
      topics: first ? (parsed.topics ?? []).slice(0, 500) : [],
      leaves: first ? (parsed.leaves ?? []).slice(0, 5000) : [],
      fires: first ? (parsed.fires ?? []).slice(0, 20000) : [],
      bots: first ? (parsed.bots ?? []).slice(0, 100) : [],
      given: messages.flatMap((m) => givenById.get(m[0]) ?? []),
      joins: first ? (parsed.joins ?? []).slice(0, 5000) : [],
    };
    i = end;
  }
}
