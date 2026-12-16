// API для Mini App: статистика, імпорт історії і картинки для сторіс.
// Кожен запит підписаний Telegram (initData), а доступ мають лише учасники групи GROUP_ID.
import type { Env } from "./bot";
import { userName } from "./format";
import {
  awardHolders,
  buildModel,
  currentAwards,
  dayOf,
  viewFor,
  type AwardId,
  type DayMessageRow,
  type DayReactionRow,
  type DayTopicRow,
  type Earned,
  type FireRow,
  type LeaveRow,
  type Model,
  type TopicRow,
} from "./stats";
import type { User } from "./telegram";

const CACHE_MS = 60_000;
const INIT_DATA_MAX_AGE_S = 24 * 3600;
const MEMBER_CACHE_MS = 5 * 60_000;
/** Безкоштовний D1 дозволяє 100 тис. записаних рядків на добу; решта лишається для живих оновлень. */
const IMPORT_DAILY_ROWS = 60_000;
const MAX_IMPORT_MESSAGES = 500;
// Картинка зберігається в base64 (+33 %), а рядок D1 — до 2 МБ.
const MAX_STORY_BYTES = 1_400_000;
const STORY_TTL_S = 3 * 24 * 3600;

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function handleApi(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method === "GET" && url.pathname.startsWith("/story/")) return serveStory(env, url);

  const chatId = Number(env.GROUP_ID);
  if (!env.BOT_TOKEN || !Number.isSafeInteger(chatId) || chatId === 0) {
    return json({ error: "not_configured" }, 503);
  }

  const user = await authenticate(request.headers.get("Authorization"), env.BOT_TOKEN);
  if (!user) return json({ error: "unauthorized" }, 401);

  // Закритий режим: поки Mini App перевіряють, відкривають лише вказані люди; усі інші бачать «Coming Soon».
  if (!canOpen(env, user.id)) return json({ error: "closed" }, 403);

  const member = await memberStatus(env, chatId, user.id);
  if (!member) return json({ error: "telegram_unavailable" }, 502);
  if (!member.isMember) return json({ error: "not_member", chat: await chatTitle(env, chatId) }, 403);

  const route = `${request.method} ${url.pathname}`;
  if (route === "GET /api/stats") return stats(env, chatId, user, member.isAdmin);
  if (route === "POST /api/story") return saveStory(request, env, url);
  if (route === "POST /api/import/check" || route === "POST /api/import") {
    if (!member.isAdmin) return json({ error: "not_admin" }, 403);
    return route === "POST /api/import" ? importChunk(request, env, chatId) : importCheck(request, env, chatId);
  }
  return json({ error: "not_found" }, 404);
}

/** APP_ACCESS "members" або не задано — відкривають усі учасники; інакше — лише Telegram ID із секрету APP_USERS. */
function canOpen(env: Env, userId: number): boolean {
  const mode = (env.APP_ACCESS ?? "").trim();
  if (mode === "" || mode === "members") return true;
  return (env.APP_USERS ?? "").split(",").some((s) => s.trim() === String(userId));
}

// ---------- Перевірка initData ----------

const enc = new TextEncoder();

async function hmac(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(data));
}

/** Ключ перевірки initData залежить лише від токена: рахуємо його один раз на воркер. */
let secretFor: { token: string; key: Promise<ArrayBuffer> } | null = null;
function webAppSecret(botToken: string): Promise<ArrayBuffer> {
  if (secretFor?.token !== botToken) secretFor = { token: botToken, key: hmac(enc.encode("WebAppData"), botToken) };
  return secretFor.key;
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Повертає користувача, якщо initData підписав Telegram для цього бота і підпис свіжий. */
export async function authenticate(header: string | null, botToken: string): Promise<User | null> {
  if (!header?.startsWith("tma ")) return null;
  const params = new URLSearchParams(header.slice(4));
  const hash = params.get("hash");
  if (!hash) return null;

  const fields = [...params.entries()].filter(([k]) => k !== "hash");
  const secret = await webAppSecret(botToken);
  // Поле signature (для перевірки без токена) зазвичай входить у рядок перевірки; про всяк випадок пробуємо й без нього.
  const variants = [fields, fields.filter(([k]) => k !== "signature")];
  let valid = false;
  for (const v of variants) {
    const check = v.map(([k, val]) => `${k}=${val}`).sort().join("\n");
    if (sameString(hex(await hmac(secret, check)), hash)) {
      valid = true;
      break;
    }
  }
  if (!valid) return null;

  const authDate = Number(params.get("auth_date"));
  if (!Number.isFinite(authDate) || Date.now() / 1000 - authDate > INIT_DATA_MAX_AGE_S) return null;
  try {
    const user = JSON.parse(params.get("user") ?? "null") as User | null;
    return user && Number.isSafeInteger(user.id) ? user : null;
  } catch {
    return null;
  }
}

// ---------- Членство в групі ----------

interface Member {
  isMember: boolean;
  isAdmin: boolean;
  isBot: boolean;
  until: number;
}

const memberCache = new Map<number, Member>();

async function memberStatus(env: Env, chatId: number, userId: number): Promise<Member | null> {
  const cached = memberCache.get(userId);
  if (cached && cached.until > Date.now()) return cached;

  const api = env.TELEGRAM_API || "https://api.telegram.org";
  let body: { ok: boolean; result?: { status: string; is_member?: boolean; user?: { is_bot?: boolean } } };
  try {
    const res = await fetch(`${api}/bot${env.BOT_TOKEN}/getChatMember?chat_id=${chatId}&user_id=${userId}`);
    body = await res.json();
    if (!body.ok && res.status !== 400) return null;
  } catch {
    // Без деталей помилки: адреса запиту містить токен бота.
    console.error("getChatMember failed");
    return null;
  }
  const status = body.result?.status ?? "left";
  const member: Member = {
    isAdmin: status === "creator" || status === "administrator",
    isMember:
      status === "creator" || status === "administrator" || status === "member" ||
      (status === "restricted" && body.result?.is_member === true),
    isBot: body.result?.user?.is_bot === true,
    until: Date.now() + MEMBER_CACHE_MS,
  };
  memberCache.set(userId, member);
  return member;
}

async function chatTitle(env: Env, chatId: number): Promise<string | null> {
  return env.DB.prepare(`SELECT title FROM chats WHERE id = ?1`).bind(chatId).first<string>("title");
}

// ---------- Статистика ----------

/** Скільки авторів з імпортованої історії перевіряти на бота за одну побудову статистики. */
const BOT_CHECKS_PER_BUILD = 20;

/**
 * Позначає, хто з ще не перевірених авторів — бот: в експорті історії такої позначки немає.
 * Кожного автора питаємо в Telegram один раз; якщо Telegram не відповів, спробуємо під час наступної побудови.
 */
async function markBots(env: Env, chatId: number): Promise<void> {
  const unknown = await env.DB.prepare(
    `SELECT s.id FROM senders s WHERE s.is_bot IS NULL AND s.id > 0
       AND (EXISTS (SELECT 1 FROM message_counts mc WHERE mc.chat_id = ?1 AND mc.author_id = s.id)
         OR EXISTS (SELECT 1 FROM leaves l WHERE l.chat_id = ?1 AND l.user_id = s.id))
     LIMIT ?2`,
  )
    .bind(chatId, BOT_CHECKS_PER_BUILD)
    .all<{ id: number }>();
  if (unknown.results.length === 0) return;
  const checked = await Promise.all(
    unknown.results.map(async ({ id }) => [id, await memberStatus(env, chatId, id)] as const),
  );
  const updates = checked
    .filter(([, m]) => m !== null)
    .map(([id, m]) => env.DB.prepare(`UPDATE senders SET is_bot = ?2 WHERE id = ?1 AND is_bot IS NULL`).bind(id, m!.isBot ? 1 : 0));
  if (updates.length > 0) await env.DB.batch(updates);
}

/** Остання модель у пам'яті воркера: поки вона свіжа, не читаємо й не розбираємо кеш з бази. */
const memo = new Map<number, { builtAt: number; model: Model }>();

async function loadModel(env: Env, chatId: number): Promise<Model> {
  const today = dayOf(Date.now() / 1000);
  const cacheMs = env.STATS_CACHE_MS !== undefined ? Number(env.STATS_CACHE_MS) : CACHE_MS;
  const fresh = (builtAt: number, model: Model) => Date.now() - builtAt < cacheMs && model.today === today;
  const hot = memo.get(chatId);
  if (hot && fresh(hot.builtAt, hot.model)) return hot.model;

  const cached = await env.DB.prepare(`SELECT built_at, json FROM stats_cache WHERE chat_id = ?1`)
    .bind(chatId)
    .first<{ built_at: number; json: string }>();
  if (cached && Date.now() - cached.built_at < cacheMs) {
    const model = JSON.parse(cached.json) as Model;
    if (fresh(cached.built_at, model)) {
      memo.set(chatId, { builtAt: cached.built_at, model });
      return model;
    }
  }

  await markBots(env, chatId);
  const [msgs, reacts, senders, topicDays, topics, leaves, fires, earned, botRows] = await env.DB.batch([
    env.DB.prepare(`SELECT day, author_id, cnt FROM day_messages WHERE chat_id = ?1 AND cnt > 0`).bind(chatId),
    env.DB.prepare(`SELECT day, author_id, reaction, cnt FROM day_reactions WHERE chat_id = ?1 AND cnt > 0`).bind(chatId),
    env.DB.prepare(
      `SELECT s.id, s.name FROM message_counts mc JOIN senders s ON s.id = mc.author_id WHERE mc.chat_id = ?1`,
    ).bind(chatId),
    env.DB.prepare(`SELECT day, topic_id, author_id, cnt FROM day_topics WHERE chat_id = ?1 AND cnt > 0`).bind(chatId),
    env.DB.prepare(`SELECT topic_id, name, icon_color FROM topics WHERE chat_id = ?1`).bind(chatId),
    env.DB.prepare(
      `SELECT l.user_id, MIN(l.date) AS first, MAX(l.date) AS last, s.name
       FROM leaves l LEFT JOIN senders s ON s.id = l.user_id WHERE l.chat_id = ?1 GROUP BY l.user_id`,
    ).bind(chatId),
    env.DB.prepare(`SELECT author_id, reactor_id, first_date FROM fire_pairs WHERE chat_id = ?1`).bind(chatId),
    env.DB.prepare(`SELECT user_id, award, date FROM awards WHERE chat_id = ?1`).bind(chatId),
    env.DB.prepare(`SELECT id FROM senders WHERE is_bot = 1`),
  ]);
  // Боти не рахуються ніде: ні їхні повідомлення, ні реакції на них, ні нагороди.
  const bots = new Set((botRows.results as Array<{ id: number }>).map((b) => b.id));
  const people = <T>(rows: T[], ...ids: Array<(r: T) => number>) =>
    bots.size === 0 ? rows : rows.filter((r) => ids.every((id) => !bots.has(id(r))));
  const msgRows = people(msgs.results as DayMessageRow[], (r) => r.author_id);
  const names: Record<string, string> = {};
  for (const s of senders.results as Array<{ id: number; name: string }>) if (!bots.has(s.id)) names[s.id] = s.name;
  const leaveRows = people(leaves.results as LeaveRow[], (r) => r.user_id);
  // Хто вийшов, міг нічого не написати: ім'я беремо з таблиці senders.
  for (const l of leaveRows) if (l.name && !names[l.user_id]) names[l.user_id] = l.name;

  const model = buildModel(
    msgRows,
    people(reacts.results as DayReactionRow[], (r) => r.author_id),
    names,
    today,
    people(topicDays.results as DayTopicRow[], (r) => r.author_id),
    topics.results as TopicRow[],
  );

  // Нагороди: хто щойно виконав умову — записуємо; отримані раніше лишаються назавжди.
  const have = people(earned.results as Array<{ user_id: number; award: AwardId; date: number }>, (e) => e.user_id).map(
    (e): Earned => [e.user_id, e.award, e.date],
  );
  const owned = new Set(have.map(([id, award]) => `${award}:${id}`));
  const fireRows = people(fires.results as FireRow[], (r) => r.author_id, (r) => r.reactor_id);
  const newAwards = currentAwards(msgRows, leaveRows, fireRows, today).filter(
    ([id, award]) => !owned.has(`${award}:${id}`),
  );
  if (newAwards.length > 0) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO awards (chat_id, user_id, award, date)
       SELECT ?1, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') FROM json_each(?2)`,
    )
      .bind(chatId, JSON.stringify(newAwards))
      .run();
  }
  model.awards = awardHolders([...have, ...newAwards], names);
  const builtAt = Date.now();
  await env.DB.prepare(
    `INSERT INTO stats_cache (chat_id, built_at, json) VALUES (?1, ?2, ?3)
     ON CONFLICT (chat_id) DO UPDATE SET built_at = excluded.built_at, json = excluded.json`,
  )
    .bind(chatId, builtAt, JSON.stringify(model))
    .run();
  memo.set(chatId, { builtAt, model });
  return model;
}

async function stats(env: Env, chatId: number, user: User, isAdmin: boolean): Promise<Response> {
  const [model, title] = await Promise.all([loadModel(env, chatId), chatTitle(env, chatId)]);
  return json({
    groupId: chatId,
    chat: { title },
    user: { id: user.id, name: model.names[user.id] ?? userName(user), admin: isAdmin },
    ...viewFor(model, user.id),
  });
}

// ---------- Імпорт історії ----------
// Файл експорту розбирає браузер (public/app/import.js) і надсилає частинами лише потрібні поля.

const utcDay = () => new Date().toISOString().slice(0, 10);

async function importUsed(env: Env): Promise<number> {
  return (await env.DB.prepare(`SELECT rows FROM import_usage WHERE day = ?1`).bind(utcDay()).first<number>("rows")) ?? 0;
}

async function importCheck(request: Request, env: Env, chatId: number): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { from?: unknown; to?: unknown } | null;
  const from = Number(body?.from);
  const to = Number(body?.to);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return json({ error: "bad_request" }, 400);
  const existing = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?1 AND message_id BETWEEN ?2 AND ?3`,
  )
    .bind(chatId, from, to)
    .first<number>("n");
  return json({ existing: existing ?? 0, remaining: Math.max(0, IMPORT_DAILY_ROWS - (await importUsed(env))) });
}

const isInt = (v: unknown): v is number => Number.isSafeInteger(v);
const isText = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

interface ImportBody {
  /** [id, unix-дата, id автора, альбом або null, тема або null (може бракувати)] */
  messages: Array<[number, number, number, string | null, (number | null)?]>;
  /** [id повідомлення, реакція, кількість] */
  reactions: Array<[number, string, number]>;
  /** [id, ім'я] */
  senders: Array<[number, string]>;
  /** [id теми, назва, колір або null]; може бракувати */
  topics?: Array<[number, string, number | null]>;
  /** [id учасника, unix-дата] — хто сам вийшов з групи; може бракувати */
  leaves?: Array<[number, number]>;
  /** [id, ім'я] — боти, яких розпізнав розбір експорту; може бракувати */
  bots?: Array<[number, string]>;
  /** [id автора, id того, хто поставив 🔥, unix-дата] — з «останніх реакцій» в експорті; може бракувати */
  fires?: Array<[number, number, number]>;
}

const MAX_IMPORT_TOPICS = 500;
const MAX_IMPORT_LEAVES = 5000;
const MAX_IMPORT_FIRES = 20000;
const MAX_IMPORT_BOTS = 100;
const isOptInt = (v: unknown) => v === undefined || v === null || isInt(v);

function validImport(b: unknown): b is ImportBody {
  const body = b as ImportBody | null;
  if (!body || !Array.isArray(body.messages) || !Array.isArray(body.reactions) || !Array.isArray(body.senders)) {
    return false;
  }
  if (body.topics !== undefined && (!Array.isArray(body.topics) || body.topics.length > MAX_IMPORT_TOPICS)) return false;
  if (body.leaves !== undefined && (!Array.isArray(body.leaves) || body.leaves.length > MAX_IMPORT_LEAVES)) return false;
  if (body.fires !== undefined && (!Array.isArray(body.fires) || body.fires.length > MAX_IMPORT_FIRES)) return false;
  if (body.bots !== undefined && (!Array.isArray(body.bots) || body.bots.length > MAX_IMPORT_BOTS)) return false;
  if (body.messages.length > MAX_IMPORT_MESSAGES || body.reactions.length > MAX_IMPORT_MESSAGES * 20) return false;
  if (body.senders.length > MAX_IMPORT_MESSAGES) return false;
  return (
    body.messages.every(
      (m) =>
        Array.isArray(m) && isInt(m[0]) && isInt(m[1]) && isInt(m[2]) && (m[3] === null || isText(m[3], 64)) && isOptInt(m[4]),
    ) &&
    body.reactions.every((r) => Array.isArray(r) && isInt(r[0]) && isText(r[1], 80) && isInt(r[2]) && r[2] > 0) &&
    body.senders.every((s) => Array.isArray(s) && isInt(s[0]) && isText(s[1], 200)) &&
    (body.topics ?? []).every((t) => Array.isArray(t) && isInt(t[0]) && isText(t[1], 128) && isOptInt(t[2])) &&
    (body.leaves ?? []).every((l) => Array.isArray(l) && isInt(l[0]) && isInt(l[1])) &&
    (body.fires ?? []).every((f) => Array.isArray(f) && isInt(f[0]) && isInt(f[1]) && isInt(f[2])) &&
    (body.bots ?? []).every((b) => Array.isArray(b) && isInt(b[0]) && b[0] > 0 && isText(b[1], 200))
  );
}

async function importChunk(request: Request, env: Env, chatId: number): Promise<Response> {
  const body = await request.json().catch(() => null);
  if (!validImport(body)) return json({ error: "bad_request" }, 400);
  if ((await importUsed(env)) >= IMPORT_DAILY_ROWS) return json({ error: "daily_limit" }, 429);

  // Номер цього імпорту: реакції з експорту додаються лише до повідомлень, щойно доданих цим запитом.
  // Повідомлення, які бот уже записав сам або імпортував раніше, не змінюються.
  const [hi, lo] = crypto.getRandomValues(new Uint32Array(2));
  const batch = (hi % 2 ** 20) * 2 ** 32 + lo + 1;
  const db = env.DB;
  const messages = JSON.stringify(body.messages);
  const results = await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO senders (id, name, username, updated_at)
         SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), NULL, 0 FROM json_each(?1)`,
      )
      .bind(JSON.stringify(body.senders)),
    // Ботів, яких розпізнав розбір експорту, позначаємо одразу; тих, кого бот бачив наживо як людей, не чіпаємо.
    db
      .prepare(
        `INSERT INTO senders (id, name, username, updated_at, is_bot)
         SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), NULL, 0, 1 FROM json_each(?1) WHERE true
         ON CONFLICT (id) DO UPDATE SET is_bot = 1 WHERE senders.is_bot IS NULL`,
      )
      .bind(JSON.stringify(body.bots ?? [])),
    // Назви тем з експорту не перезаписують назви, які бот бачив сам: вони свіжіші.
    db
      .prepare(
        `INSERT OR IGNORE INTO topics (chat_id, topic_id, name, icon_color, updated_at)
         SELECT ?2, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), 0
         FROM json_each(?1)`,
      )
      .bind(JSON.stringify(body.topics ?? []), chatId),
    db
      .prepare(
        `INSERT OR IGNORE INTO messages (chat_id, message_id, author_id, date, media_group_id, import_batch, topic_id)
         SELECT ?2, json_extract(value, '$[0]'), json_extract(value, '$[2]'), json_extract(value, '$[1]'),
                json_extract(value, '$[3]'), ?3, json_extract(value, '$[4]')
         FROM json_each(?1)`,
      )
      .bind(messages, chatId, batch),
    // Повідомленням, які бот записав раніше без теми, тему дописуємо з експорту.
    db
      .prepare(
        `UPDATE messages SET topic_id = (
           SELECT json_extract(j.value, '$[4]') FROM json_each(?1) j WHERE json_extract(j.value, '$[0]') = messages.message_id
         )
         WHERE chat_id = ?2 AND topic_id IS NULL AND message_id IN (
           SELECT json_extract(value, '$[0]') FROM json_each(?1) WHERE json_extract(value, '$[4]') IS NOT NULL
         )`,
      )
      .bind(messages, chatId),
    db
      .prepare(
        `INSERT OR IGNORE INTO reaction_totals (chat_id, message_id, reaction, cnt)
         SELECT ?2, json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]'), json_extract(j.value, '$[2]')
         FROM json_each(?1) j
         WHERE EXISTS (
           SELECT 1 FROM messages m
           WHERE m.chat_id = ?2 AND m.message_id = json_extract(j.value, '$[0]') AND m.import_batch = ?3
         )`,
      )
      .bind(JSON.stringify(body.reactions), chatId, batch),
    db
      .prepare(
        `INSERT OR IGNORE INTO leaves (chat_id, user_id, date)
         SELECT ?2, json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?1)`,
      )
      .bind(JSON.stringify(body.leaves ?? []), chatId),
    db
      .prepare(
        `INSERT INTO fire_pairs (chat_id, author_id, reactor_id, first_date)
         SELECT ?2, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]')
         FROM json_each(?1) WHERE json_extract(value, '$[0]') <> json_extract(value, '$[1]')
         ON CONFLICT (chat_id, author_id, reactor_id) DO UPDATE SET first_date = excluded.first_date
         WHERE excluded.first_date < fire_pairs.first_date`,
      )
      .bind(JSON.stringify(body.fires ?? []), chatId),
    db.prepare(`DELETE FROM stats_cache WHERE chat_id = ?1`).bind(chatId),
    // meta.changes враховує й рядки, записані тригерами, тож нові повідомлення рахуємо окремо.
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM json_each(?1) j
         JOIN messages m ON m.chat_id = ?2 AND m.message_id = json_extract(j.value, '$[0]')
         WHERE m.import_batch = ?3`,
      )
      .bind(messages, chatId, batch),
  ]);

  memo.delete(chatId);
  const written = results.reduce((sum, r) => sum + (r.meta.rows_written ?? 0), 0);
  await db
    .prepare(`INSERT INTO import_usage (day, rows) VALUES (?1, ?2) ON CONFLICT (day) DO UPDATE SET rows = rows + excluded.rows`)
    .bind(utcDay(), written)
    .run();
  const added = (results.at(-1)?.results[0] as { n: number } | undefined)?.n ?? 0;
  return json({ added, written });
}

// ---------- Картинки для сторіс ----------

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function saveStory(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.headers.get("Content-Type") !== "image/jpeg") return json({ error: "bad_request" }, 400);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length === 0 || bytes.length > MAX_STORY_BYTES || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return json({ error: "bad_request" }, 400);
  }
  const id = hex(crypto.getRandomValues(new Uint8Array(16)).buffer as ArrayBuffer);
  const now = Math.floor(Date.now() / 1000);
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM story_images WHERE created < ?1`).bind(now - STORY_TTL_S),
    env.DB.prepare(`INSERT INTO story_images (id, data, created) VALUES (?1, ?2, ?3)`).bind(id, toBase64(bytes), now),
  ]);
  return json({ url: `${url.origin}/story/${id}.jpg` });
}

async function serveStory(env: Env, url: URL): Promise<Response> {
  const id = /^\/story\/([0-9a-f]{32})\.jpg$/.exec(url.pathname)?.[1];
  const data = id ? await env.DB.prepare(`SELECT data FROM story_images WHERE id = ?1`).bind(id).first<string>("data") : null;
  if (!data) return new Response("Not found", { status: 404 });
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  return new Response(bytes, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" } });
}
