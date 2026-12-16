// API для Mini App: статистика, імпорт історії і картинки для сторіс.
// Кожен запит підписаний Telegram (initData), а доступ мають лише учасники групи GROUP_ID.
import type { Env } from "./bot";
import { reactionLabel, userName } from "./format";
import { emptyScan, scan, type ScanRow, type ScanState } from "./scan";
import {
  awardHolders,
  buildModel,
  currentAwards,
  dayOf,
  viewFor,
  yearAwards,
  type AwardId,
  type DayGivenRow,
  type DayMessageRow,
  type DayReactionRow,
  type DayTopicRow,
  type Earned,
  type FireRow,
  type JoinRow,
  type LeaveRow,
  type Model,
  type TopicRow,
  type TopPost,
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

/** Скільки найпопулярніших повідомлень року показувати. */
const TOP_POSTS = 8;
/** Скільки повідомлень переглядати за один запит і найбільше за одну побудову статистики. */
const SCAN_PAGE = 10_000;
const SCAN_MAX = 80_000;
/** Повідомлення переглядаються, коли їм щонайменше стільки секунд: реакції на них уже з'явилися. */
const SCAN_LAG_S = 12 * 3600;

/**
 * Переглядає нові повідомлення по черзі (scan.ts) і зберігає стан. Повертає рекорди років і нагороди, умову яких щойно виконано.
 * Після імпорту історії стану немає — перегляд починається з першого повідомлення (за кілька побудов, якщо історія велика).
 */
async function scanMessages(env: Env, chatId: number, bots: Set<number>) {
  const saved = await env.DB.prepare(`SELECT json FROM scan_state WHERE chat_id = ?1`).bind(chatId).first<string>("json");
  let state: ScanState = emptyScan();
  if (saved) {
    try {
      const s = JSON.parse(saved) as ScanState;
      if (s?.v === 1) state = s;
    } catch {}
  }
  const lag = env.SCAN_LAG_S !== undefined ? Number(env.SCAN_LAG_S) : SCAN_LAG_S;
  const until = Math.floor(Date.now() / 1000) - lag;
  const earned: Earned[] = [];
  const before = state.cursor;
  for (let done = 0; done < SCAN_MAX; done += SCAN_PAGE) {
    const rows = (
      await env.DB.prepare(
        `SELECT m.message_id AS id, m.author_id AS a, m.date AS d, m.topic_id AS t, m.media_group_id AS g,
                (EXISTS (SELECT 1 FROM reaction_totals rt WHERE rt.chat_id = m.chat_id AND rt.message_id = m.message_id AND rt.cnt > 0)
                 OR EXISTS (SELECT 1 FROM reactions r WHERE r.chat_id = m.chat_id AND r.message_id = m.message_id AND r.reactor_id <> m.author_id)) AS x
         FROM messages m WHERE m.chat_id = ?1 AND m.message_id > ?2 AND m.date <= ?3
         ORDER BY m.message_id LIMIT ?4`,
      )
        .bind(chatId, state.cursor, until, SCAN_PAGE)
        .all<ScanRow>()
    ).results;
    earned.push(...scan(state, rows, bots));
    if (rows.length < SCAN_PAGE) break;
  }
  if (state.cursor !== before || !saved) {
    await env.DB.prepare(
      `INSERT INTO scan_state (chat_id, cursor, json) VALUES (?1, ?2, ?3)
       ON CONFLICT (chat_id) DO UPDATE SET cursor = excluded.cursor, json = excluded.json`,
    )
      .bind(chatId, state.cursor, JSON.stringify(state))
      .run();
  }
  return { years: state.years, earned };
}

/** Які реакції стоять на найпопулярніших повідомленнях: до трьох найчастіших на кожному. */
async function postReactions(env: Env, chatId: number, posts: Array<Omit<TopPost, "reactions">>): Promise<TopPost[]> {
  if (posts.length === 0) return [];
  const ids = JSON.stringify(posts.map((p) => p.id));
  const rows = (
    await env.DB.prepare(
      `SELECT message_id AS id, reaction, SUM(n) AS n FROM (
         SELECT message_id, reaction, cnt AS n FROM reaction_totals
         WHERE chat_id = ?1 AND message_id IN (SELECT value FROM json_each(?2))
         UNION ALL
         SELECT r.message_id, r.reaction, 1 FROM reactions r
         JOIN messages mm ON mm.chat_id = r.chat_id AND mm.message_id = r.message_id
         WHERE r.chat_id = ?1 AND r.message_id IN (SELECT value FROM json_each(?2)) AND r.reactor_id <> mm.author_id
       ) GROUP BY message_id, reaction ORDER BY n DESC`,
    )
      .bind(chatId, ids)
      .all<{ id: number; reaction: string; n: number }>()
  ).results;
  return posts.map((p) => ({
    ...p,
    reactions: rows.filter((r) => r.id === p.id && r.n > 0).slice(0, 3).map((r): [string, number] => [reactionLabel(r.reaction), r.n]),
  }));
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
  const bots = new Set(
    ((await env.DB.prepare(`SELECT id FROM senders WHERE is_bot = 1`).all<{ id: number }>()).results).map((b) => b.id),
  );
  // Спершу переглядаємо нові повідомлення: нагороди за порядком і часом доби, рекорди року.
  const scanned = await scanMessages(env, chatId, bots);
  const year = new Date(today * 86400000).getUTCFullYear();
  const yearFrom = Date.UTC(year, 0, 1) / 1000 - 7200;

  const [msgs, reacts, given, senders, topicDays, topics, leaves, fires, earned, joins, posts] = await env.DB.batch([
    env.DB.prepare(`SELECT day, author_id, cnt FROM day_messages WHERE chat_id = ?1 AND cnt > 0`).bind(chatId),
    env.DB.prepare(`SELECT day, author_id, reaction, cnt FROM day_reactions WHERE chat_id = ?1 AND cnt > 0`).bind(chatId),
    env.DB.prepare(`SELECT day, reactor_id, reaction, cnt FROM day_given WHERE chat_id = ?1 AND cnt > 0`).bind(chatId),
    env.DB.prepare(`SELECT id, name FROM senders`),
    env.DB.prepare(`SELECT day, topic_id, author_id, cnt FROM day_topics WHERE chat_id = ?1 AND cnt > 0`).bind(chatId),
    env.DB.prepare(`SELECT topic_id, name, icon_color FROM topics WHERE chat_id = ?1`).bind(chatId),
    env.DB.prepare(
      `SELECT l.user_id, MIN(l.date) AS first, MAX(l.date) AS last, s.name
       FROM leaves l LEFT JOIN senders s ON s.id = l.user_id WHERE l.chat_id = ?1 GROUP BY l.user_id`,
    ).bind(chatId),
    env.DB.prepare(`SELECT author_id, reactor_id, first_date FROM fire_pairs WHERE chat_id = ?1`).bind(chatId),
    env.DB.prepare(`SELECT user_id, award, date FROM awards WHERE chat_id = ?1`).bind(chatId),
    env.DB.prepare(`SELECT user_id, date FROM joins WHERE chat_id = ?1`).bind(chatId),
    // Повідомлення року з найбільшою кількістю реакцій (власні реакції не рахуються).
    env.DB.prepare(
      `SELECT s.message_id AS id, m.author_id AS author, m.date AS date, m.topic_id AS topic, SUM(s.n) AS n
       FROM (
         SELECT message_id, SUM(cnt) AS n FROM reaction_totals WHERE chat_id = ?1 AND cnt > 0 GROUP BY message_id
         UNION ALL
         SELECT r.message_id, COUNT(*) FROM reactions r
         JOIN messages mm ON mm.chat_id = r.chat_id AND mm.message_id = r.message_id
         WHERE r.chat_id = ?1 AND r.reactor_id <> mm.author_id GROUP BY r.message_id
       ) s
       JOIN messages m ON m.chat_id = ?1 AND m.message_id = s.message_id
       WHERE m.date >= ?2 AND m.author_id NOT IN (SELECT id FROM senders WHERE is_bot = 1)
       GROUP BY s.message_id ORDER BY n DESC, s.message_id DESC LIMIT ?3`,
    ).bind(chatId, yearFrom, TOP_POSTS),
  ]);
  // Боти не рахуються ніде: ні їхні повідомлення, ні реакції на них, ні нагороди.
  const people = <T>(rows: T[], ...ids: Array<(r: T) => number>) =>
    bots.size === 0 ? rows : rows.filter((r) => ids.every((id) => !bots.has(id(r))));
  const msgRows = people(msgs.results as DayMessageRow[], (r) => r.author_id);
  const givenRows = people(given.results as DayGivenRow[], (r) => r.reactor_id);
  const names: Record<string, string> = {};
  for (const s of senders.results as Array<{ id: number; name: string }>) if (!bots.has(s.id)) names[s.id] = s.name;
  const leaveRows = people(leaves.results as LeaveRow[], (r) => r.user_id);

  const model = buildModel({
    msgs: msgRows,
    reacts: people(reacts.results as DayReactionRow[], (r) => r.author_id),
    given: givenRows,
    names,
    today,
    topicRows: people(topicDays.results as DayTopicRow[], (r) => r.author_id),
    topicInfo: topics.results as TopicRow[],
    years: scanned.years,
    posts: await postReactions(env, chatId, posts.results as Array<Omit<TopPost, "reactions">>),
  });

  // Нагороди: хто щойно виконав умову — записуємо; отримані раніше лишаються назавжди (з найпершою датою).
  const have = people(earned.results as Array<{ user_id: number; award: AwardId; date: number }>, (e) => e.user_id).map(
    (e): Earned => [e.user_id, e.award, e.date],
  );
  const owned = new Map(have.map(([id, award, date]) => [`${award}:${id}`, date]));
  const fireRows = people(fires.results as FireRow[], (r) => r.author_id, (r) => r.reactor_id);
  const found = [
    ...currentAwards(msgRows, leaveRows, fireRows, today, givenRows, people(joins.results as JoinRow[], (r) => r.user_id)),
    ...scanned.earned.filter(([id]) => !bots.has(id)),
  ];
  const newAwards = new Map<string, Earned>();
  for (const e of found) {
    const key = `${e[1]}:${e[0]}`;
    const old = owned.get(key);
    if ((old === undefined || e[2] < old) && (!newAwards.has(key) || e[2] < newAwards.get(key)![2])) newAwards.set(key, e);
  }
  if (newAwards.size > 0) {
    await env.DB.prepare(
      `INSERT INTO awards (chat_id, user_id, award, date)
       SELECT ?1, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') FROM json_each(?2) WHERE true
       ON CONFLICT (chat_id, award, user_id) DO UPDATE SET date = excluded.date WHERE excluded.date < awards.date`,
    )
      .bind(chatId, JSON.stringify([...newAwards.values()]))
      .run();
  }
  const all = new Map(have.map((e) => [`${e[1]}:${e[0]}`, e]));
  for (const [k, e] of newAwards) all.set(k, e);
  model.awards = awardHolders([...all.values()], names);
  if (model.groupWrap) model.groupWrap.awards = yearAwards(model.awards, model.groupWrap.year);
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
  /** [id повідомлення, хто поставив, реакція, unix-дата] — «останні реакції» з експорту; може бракувати */
  given?: Array<[number, number, string, number]>;
  /** [id учасника, unix-дата] — хто зайшов у групу; може бракувати */
  joins?: Array<[number, number]>;
}

const MAX_IMPORT_TOPICS = 500;
const MAX_IMPORT_LEAVES = 5000;
const MAX_IMPORT_FIRES = 20000;
const MAX_IMPORT_BOTS = 100;
const MAX_IMPORT_GIVEN = 20000;
const MAX_IMPORT_JOINS = 5000;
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
  if (body.given !== undefined && (!Array.isArray(body.given) || body.given.length > MAX_IMPORT_GIVEN)) return false;
  if (body.joins !== undefined && (!Array.isArray(body.joins) || body.joins.length > MAX_IMPORT_JOINS)) return false;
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
    (body.bots ?? []).every((b) => Array.isArray(b) && isInt(b[0]) && b[0] > 0 && isText(b[1], 200)) &&
    (body.given ?? []).every((g) => Array.isArray(g) && isInt(g[0]) && isInt(g[1]) && isText(g[2], 80) && isInt(g[3])) &&
    (body.joins ?? []).every((j) => Array.isArray(j) && isInt(j[0]) && isInt(j[1]))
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
    // Хто ставив реакції: повтор нічого не змінює; тригери рахують поставлені реакції і «Сам собі вершок».
    db
      .prepare(
        `INSERT OR IGNORE INTO given_import (chat_id, message_id, reactor_id, reaction, date)
         SELECT ?2, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]')
         FROM json_each(?1)`,
      )
      .bind(JSON.stringify(body.given ?? []), chatId),
    db
      .prepare(
        `INSERT OR IGNORE INTO joins (chat_id, user_id, date)
         SELECT ?2, json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?1)`,
      )
      .bind(JSON.stringify(body.joins ?? []), chatId),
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
  const added = (results.at(-1)?.results[0] as { n: number } | undefined)?.n ?? 0;
  // Додано старіші повідомлення — перегляд по черзі треба почати спочатку.
  if (added > 0) await db.prepare(`DELETE FROM scan_state WHERE chat_id = ?1`).bind(chatId).run();
  const written = results.reduce((sum, r) => sum + (r.meta.rows_written ?? 0), 0);
  await db
    .prepare(`INSERT INTO import_usage (day, rows) VALUES (?1, ?2) ON CONFLICT (day) DO UPDATE SET rows = rows + excluded.rows`)
    .bind(utcDay(), written)
    .run();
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
