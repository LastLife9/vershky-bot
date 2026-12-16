// Локальна перевірка Mini App: підпис initData, доступ лише учасникам, статистика, імпорт історії, сторіс.
// Потрібен запущений `npm run dev` з .dev.vars як у .dev.vars.example і чиста локальна база.
// Скрипт сам піднімає підробний Bot API на порту 8790 (відповідає на getChatMember).
//
//   npm run smoke:app

import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chunks, parseExport } from "../public/app/import.js";
import { emptyScan, scan } from "../src/scan.ts";

// Логіку нагород з src/stats.ts перевіряємо напряму: Node виконує TypeScript, але шляхи імпорту мають бути з розширенням.
const tmp = mkdtempSync(join(tmpdir(), "vershky-smoke-"));
for (const f of ["stats.ts", "format.ts", "scan.ts"]) {
  writeFileSync(join(tmp, f), readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8").replace(/from "\.\/(\w+)"/g, 'from "./$1.ts"'));
}
const { currentAwards, dayOf } = await import(pathToFileURL(join(tmp, "stats.ts")).href);
rmSync(tmp, { recursive: true, force: true });

const BASE = process.env.SMOKE_URL ?? "http://127.0.0.1:8787";
const SECRET = "local-test-secret";
const TOKEN = "123456:local-test-token";
const GROUP = { id: -1001000000001, type: "supergroup", title: "Тестова група" };
const OLD_GROUP = { id: -700, type: "group", title: "Тестова група" };

const ALICE = { id: 1, is_bot: false, first_name: "Олена" }; // власниця групи
const BOB = { id: 2, is_bot: false, first_name: "Андрій" }; // учасник
const CAROL = { id: 3, is_bot: false, first_name: "Марія" }; // учасниця
const GUEST = { id: 99, is_bot: false, first_name: "Гість" }; // не в групі
const STATUSES = { 1: "creator", 2: "member", 3: "member", 50: "member", 51: "member" };
const BOTS = new Set(["50", "51", "52"]); // боти в групі: getChatMember повертає user.is_bot

const now = Math.floor(Date.now() / 1000);
const DAY = 86400;
let failures = 0;
let updateId = 5000;

function check(name, condition, details) {
  if (condition) {
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.log(`  ✗ ${name}`);
    if (details !== undefined) console.log(`    ${String(details).replace(/\n/g, "\n    ")}`);
  }
}

// ---------- Підробний Bot API ----------
const telegram = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const ok = url.pathname === `/bot${TOKEN}/getChatMember` && url.searchParams.get("chat_id") === String(GROUP.id);
  res.setHeader("Content-Type", "application/json");
  if (!ok) {
    res.statusCode = 401;
    return res.end(JSON.stringify({ ok: false, error_code: 401 }));
  }
  const uid = url.searchParams.get("user_id");
  const status = STATUSES[uid] ?? "left";
  res.end(JSON.stringify({ ok: true, result: { status, user: { id: Number(uid), is_bot: BOTS.has(uid) } } }));
});
await new Promise((r) => telegram.listen(8790, "127.0.0.1", r));

// ---------- Помічники ----------
function initData(user, { authDate = now, token = TOKEN } = {}) {
  const params = new URLSearchParams({ auth_date: String(authDate), query_id: "AAHtest", user: JSON.stringify(user), signature: "sig" });
  const check = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  params.set("hash", createHmac("sha256", secret).update(check).digest("hex"));
  return params.toString();
}

async function call(path, user, { method = "GET", body, type = "application/json", auth } = {}) {
  const headers = {};
  if (auth !== undefined) headers.Authorization = auth;
  else if (user) headers.Authorization = `tma ${initData(user)}`;
  if (body !== undefined) headers["Content-Type"] = type;
  const res = await fetch(BASE + path, { method, headers, body: type === "application/json" && body !== undefined ? JSON.stringify(body) : body });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text, type: res.headers.get("Content-Type") };
}

async function send(update) {
  const res = await fetch(`${BASE}/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": SECRET },
    body: JSON.stringify({ update_id: ++updateId, ...update }),
  });
  if (res.status !== 200) throw new Error(`webhook ${res.status}`);
}
const message = (chat, from, message_id, date, extra = {}) =>
  send({ message: { message_id, date, chat, from, text: "привіт", ...extra } });
const react = (chat, user, message_id, oldR, newR) =>
  send({
    message_reaction: {
      chat, message_id, user, date: now,
      old_reaction: oldR.map((emoji) => ({ type: "emoji", emoji })),
      new_reaction: newR.map((emoji) => ({ type: "emoji", emoji })),
    },
  });
const stats = async (user) => (await call("/api/stats", user)).json;
const pick = (p) => p && { msgs: p.msgs, reacts: p.reacts };

// ---------- Безпека ----------
console.log("Доступ");
let r = await call("/api/stats", null);
check("без initData — 401", r.status === 401, r.status);
r = await call("/api/stats", null, { auth: `tma ${initData(BOB, { token: "999:other-bot" })}` });
check("initData іншого бота — 401", r.status === 401, r.status);
r = await call("/api/stats", null, { auth: `tma ${initData(BOB).replace("%D0%90", "%D0%91")}` });
check("змінене ім'я в initData — 401", r.status === 401, r.status);
r = await call("/api/stats", null, { auth: `tma ${initData(BOB, { authDate: now - 2 * DAY })}` });
check("initData старіший за добу — 401", r.status === 401, r.status);
r = await call("/api/stats", GUEST);
check("не учасник групи — 403 not_member", r.status === 403 && r.json?.error === "not_member", r.text);
r = await call("/story/0123456789abcdef0123456789abcdef.jpg", null);
check("неіснуюча картинка — 404", r.status === 404, r.status);

// ---------- Живі дані ----------
console.log("Статистика з живих оновлень");
await message(GROUP, ALICE, 100, now - 3600);
await message(GROUP, ALICE, 101, now - 2 * DAY);
await message(GROUP, BOB, 102, now - 3600);
await message(GROUP, CAROL, 103, now - 10 * DAY);
await react(GROUP, BOB, 100, [], ["👍"]);
await react(GROUP, CAROL, 100, [], ["❤"]);
await react(GROUP, ALICE, 102, [], ["🔥"]);
await react(GROUP, ALICE, 101, [], ["👍"]); // на власне — не рахується

r = await call("/api/stats", BOB);
let s = r.json;
check("учасник бачить статистику (200), не адмін", r.status === 200 && s?.user?.admin === false && s?.user?.name === "Андрій", r.text);
check("групу видно за id і назвою", s?.groupId === GROUP.id && s?.chat?.title === GROUP.title, JSON.stringify(s?.chat));
const week = s?.periods?.week;
check(
  "тиждень: група 3 повідомлення, 3 реакції, 2 учасники",
  week?.group?.msgs === 3 && week.group.reacts === 3 && week.group.members === 2,
  JSON.stringify(week?.group),
);
check(
  "тиждень: зміна до минулого тижня (+200% повідомлень, +1 учасник)",
  JSON.stringify(week?.group?.delta) === JSON.stringify([200, null, 1]),
  JSON.stringify(week?.group?.delta),
);
check("тиждень: 7 стовпчиків", week?.labels?.length === 7 && week.group.series[0].reduce((a, b) => a + b) === 3, JSON.stringify(week?.labels));
check(
  "тиждень: рейтинг [отримали, повідомлення, поставили]: Олена 2/2/1, Андрій 1/1/1, Марія лише поставила 1",
  JSON.stringify(week?.group?.rating?.map((x) => x.slice(0, 5))) === JSON.stringify([[1, "Олена", 2, 2, 1], [2, "Андрій", 1, 1, 1], [3, "Марія", 0, 0, 1]]),
  JSON.stringify(week?.group?.rating),
);
check("у рядку рейтингу — найчастіші отримані реакції", JSON.stringify(week?.group?.rating?.[1]?.[5]) === '[["🔥",1]]', JSON.stringify(week?.group?.rating?.[1]));
check(
  "Андрій поставив 1 реакцію 👍; власна реакція Олени не рахується як поставлена",
  week?.me?.given === 1 && JSON.stringify(week.me.givenReactions) === '[["👍",1]]' && week.group.given === 3,
  JSON.stringify({ me: week?.me, given: week?.group?.given }),
);
check(
  "реакції групи: хто ставив і хто отримав",
  JSON.stringify(week?.group?.reactions?.find((x) => x[0] === "👍")?.slice(2)) === "[[[2,1]],[[1,1]]]",
  JSON.stringify(week?.group?.reactions),
);
check("на тижні по стовпчиках — хто писав найбільше", JSON.stringify(week?.group?.tops?.[0]?.flat()?.map((x) => x[0]).sort()) === "[1,1,2]" || (week?.group?.tops?.[0]?.flat()?.length ?? 0) >= 2, JSON.stringify(week?.group?.tops));
check("імена учасників для списків", s?.names?.[1] === "Олена" && s.names[3] === "Марія", JSON.stringify(s?.names));
check(
  "Андрій бачить себе: 1 повідомлення, 1 реакція, 2 місце з 2",
  JSON.stringify(pick(week?.me)) === '{"msgs":1,"reacts":1}' && week.me.rank === 2 && week.me.of === 2,
  JSON.stringify(week?.me),
);
check("місяць: 4 повідомлення, 3 учасники, 4 стовпчики", s?.periods?.month?.group?.msgs === 4 && s.periods.month.group.members === 3 && s.periods.month.labels.length === 4, JSON.stringify(s?.periods?.month?.group));

s = await stats(ALICE);
check("власниця групи — адмін", s?.user?.admin === true, JSON.stringify(s?.user));
check(
  "Олена: 2 повідомлення, 2 реакції, середнє 1, 1 місце",
  JSON.stringify(pick(s?.periods?.week?.me)) === '{"msgs":2,"reacts":2}' && s.periods.week.me.avg === 1 && s.periods.week.me.rank === 1,
  JSON.stringify(s?.periods?.week?.me),
);
check("Олена: реакції 👍 і ❤", JSON.stringify(s?.periods?.week?.me?.reactions?.map((x) => x[0]).sort()) === JSON.stringify(["❤", "👍"]), JSON.stringify(s?.periods?.week?.me?.reactions));
check("у Олени є підсумок року", s?.wrap?.msgs === 2 && s.wrap.year === new Date().getFullYear(), JSON.stringify(s?.wrap));
check(
  "є підсумок року групи",
  s?.groupWrap?.year === new Date().getFullYear() && s.groupWrap.msgs >= 3 && s.groupWrap.members >= 2 && Array.isArray(s.groupWrap.month),
  JSON.stringify(s?.groupWrap),
);
const post = s?.groupWrap?.posts?.[0];
check(
  "найзалайканіше повідомлення року: #100 Олени, 2 реакції, без тексту",
  post?.id === 100 && post.author === 1 && post.n === 2 && post.reactions.length === 2 && !("text" in post),
  JSON.stringify(s?.groupWrap?.posts),
);
check(
  "підсумок року: топи, години доби, рекорди",
  s?.groupWrap?.topMsgs?.[0]?.[0] === 1 && s.groupWrap.topGiven.length === 3 && s.groupWrap.hours?.reduce((a, b) => a + b) === 4 && s.groupWrap.days >= 2,
  JSON.stringify(s?.groupWrap),
);
check("«Сам собі вершок»: Олена поставила реакцію на своє", JSON.stringify((s?.awards?.self ?? []).map((h) => h[0])) === "[1]", JSON.stringify(s?.awards?.self));

await react(GROUP, BOB, 100, ["👍"], []);
s = await stats(ALICE);
check("знята реакція віднімається", s?.periods?.week?.me?.reacts === 1 && s.periods.week.group.reacts === 2, JSON.stringify(s?.periods?.week?.me));
await react(GROUP, BOB, 100, [], ["👍"]);

// ---------- Імпорт ----------
console.log("Імпорт історії");
const msg = (id, daysAgo, fromId, from, extra = {}) => ({
  id, type: "message", date: "2026-01-01T00:00:00", date_unixtime: String(now - daysAgo * DAY), from, from_id: fromId, text: "", ...extra,
});
const EXPORT = {
  name: "Тестова група",
  type: "private_supergroup",
  id: 1000000001,
  messages: [
    msg(1, 40, "user1", "Олена", {
      reactions: [{ type: "emoji", count: 3, emoji: "❤️", recent: [{ from: "Олена", from_id: "user1" }, { from: "Андрій", from_id: "user2" }] }],
    }),
    { id: 2, type: "service", date_unixtime: String(now - 40 * DAY), actor: "Олена", actor_id: "user1", action: "pin_message" },
    msg(5, 50, "user2", "Андрій", { photo: "(File not included)" }),
    msg(6, 50, "user2", "Андрій", { photo: "(File not included)" }),
    msg(7, 60, "channel1000000001", "Тестова група"),
    msg(8, 70, "user4", "Новенька", {
      reactions: [{ type: "paid", count: 2 }, { type: "custom_emoji", count: 1, document_id: "5368324170671202286" }],
    }),
    msg(102, 0, "user2", "Андрій", { reactions: [{ type: "emoji", count: 5, emoji: "👍" }] }),
  ],
};

const parsed = parseExport(EXPORT, GROUP.id);
check("експорт розібрано: 6 повідомлень, 5 дописів (альбом = 1), без службових", parsed.messages?.length === 6 && parsed.posts === 5, JSON.stringify(parsed.messages));
check("альбом позначено однаково", parsed.messages[1][3] === "import:5" && parsed.messages[2][3] === "import:5", JSON.stringify(parsed.messages.slice(1, 3)));
check("власна реакція не рахується, ❤️ = ❤", JSON.stringify(parsed.reactions[0]) === '[1,"❤",2]', JSON.stringify(parsed.reactions));
check("анонімний адмін = група", parsed.messages[3][2] === GROUP.id, JSON.stringify(parsed.messages[3]));
check("експорт іншого чату не приймається", parseExport({ ...EXPORT, id: 5 }, GROUP.id).error === "wrong_chat");
check("повний експорт (chats.list) теж читається", parseExport({ chats: { list: [{ id: 7, name: "інший", messages: [] }, EXPORT] } }, GROUP.id).posts === 5);
const buttons = [[{ type: "callback", text: "👍" }]];
const bp = parseExport({ ...EXPORT, messages: [
  msg(20, 40, "user50", "Цитатник", { inline_bot_buttons: buttons, reactions: [{ type: "emoji", count: 2, emoji: "🔥", recent: [{ from: "Олена", from_id: "user1" }] }] }),
  msg(21, 40, "user50", "Цитатник"),
  msg(22, 40, "user2", "Андрій", { inline_bot_buttons: buttons, forwarded_from: "Цитатник" }),
  msg(23, 40, "user3", "Марія", { inline_bot_buttons: buttons, via_bot: "@gamebot" }),
] }, GROUP.id);
check(
  "бот у експорті (кнопки від себе) пропущений з реакціями й вогниками; переслане і через інлайн-бота — ні",
  JSON.stringify(bp.bots) === '[[50,"Цитатник"]]' && JSON.stringify(bp.messages.map((m) => m[0])) === "[22,23]" &&
    bp.reactions.length === 0 && bp.fires.length === 0 && [...chunks(bp)][0].bots.length === 1,
  JSON.stringify({ bots: bp.bots, messages: bp.messages, fires: bp.fires }),
);
const parts = [...chunks(parsed, 2)];
check("альбом не розривається між частинами", parts.every((p) => new Set(p.messages.map((m) => m[3]).filter(Boolean)).size <= 1) && parts.flatMap((p) => p.messages).length === 6, JSON.stringify(parts.map((p) => p.messages.map((m) => m[0]))));

const body = [...chunks(parsed)][0];
r = await call("/api/import", BOB, { method: "POST", body });
check("учасник без прав адміна не може імпортувати — 403", r.status === 403 && r.json?.error === "not_admin", r.text);
r = await call("/api/import", ALICE, { method: "POST", body: { messages: [["x"]], reactions: [], senders: [] } });
check("неправильні дані — 400", r.status === 400, r.text);
r = await call("/api/import/check", ALICE, { method: "POST", body: { from: parsed.minId, to: parsed.maxId } });
check("перевірка: 3 повідомлення вже є (100–102)", r.json?.existing === 3 && r.json.remaining > 0, r.text);
r = await call("/api/import", ALICE, { method: "POST", body });
check("імпорт додав 5 нових, #102 пропущено", r.status === 200 && r.json?.added === 5 && r.json.written > 0, r.text);
r = await call("/api/import", ALICE, { method: "POST", body });
check("повторний імпорт нічого не додає і не пише", r.json?.added === 0 && r.json.written === 0, r.text);
check("експорт: хто ставив реакції (з останніх), з власною", JSON.stringify(parsed.given?.map((g) => [g[0], g[1], g[2]])) === '[[1,1,"❤"],[1,2,"❤"]]', JSON.stringify(parsed.given));

s = await stats(ALICE);
const all = s?.periods?.all;
check("весь час: 8 повідомлень, 8 реакцій", all?.group?.msgs === 8 && all.group.reacts === 8, JSON.stringify(all?.group));
check(
  "весь час: рейтинг з імпортом",
  JSON.stringify(all?.group?.rating?.map((x) => [x[1], x[2], x[3]])) ===
    JSON.stringify([["Олена", 4, 3], ["Новенька", 3, 1], ["Андрій", 1, 2], ["Марія", 0, 1], ["Тестова група", 0, 1]]),
  JSON.stringify(all?.group?.rating),
);
check(
  "весь час: реакції групи разом з ⭐ і 🧩",
  JSON.stringify(Object.fromEntries(all?.group?.reactions ?? [])) === JSON.stringify({ "❤": 3, "⭐": 2, "👍": 1, "🔥": 1, "🧩": 1 }) ||
    ["❤", "⭐", "👍", "🔥", "🧩"].every((k) => (all?.group?.reactions ?? []).some((x) => x[0] === k)),
  JSON.stringify(all?.group?.reactions),
);
check("тиждень не змінився від старої історії", s?.periods?.week?.group?.msgs === 3, JSON.stringify(s?.periods?.week?.group));
check(
  "поставлені з історії: Андрій 1 живу + 1 з експорту; власна Олени — ні",
  all?.group?.rating?.find((x) => x[0] === 2)?.[4] === 2 && all.group.rating.find((x) => x[0] === 1)?.[4] === 1,
  JSON.stringify(all?.group?.rating),
);
check("«Сам собі вершок» датується найпершим разом (з історії)", s?.awards?.self?.[0]?.[2] === now - 40 * DAY, JSON.stringify(s?.awards?.self));
check("стовпчики «весь час» — по місяцях", all?.labels?.length >= 2 && all.labels.length <= 4, JSON.stringify(all?.labels));

// ---------- Теми форуму ----------
console.log("Теми форуму");
check("до тем: група не форум, тем немає", s?.forum === false && JSON.stringify(all?.group?.topics) === "[]", JSON.stringify(all?.group?.topics));
const FORUM = { ...GROUP, is_forum: true };
const created = (id, name, color) => ({ message_id: id, date: now - 7200, chat: FORUM, from: ALICE, forum_topic_created: { name, icon_color: color } });
await send({ message: created(200, "Мемчики", 0x6fb9f0) }); // службове: створено тему
await send({ message: { message_id: 201, date: now - 3600, chat: FORUM, from: BOB, text: "1", message_thread_id: 200, is_topic_message: true, reply_to_message: created(200, "Мемчики", 0x6fb9f0) } });
await send({ message: { message_id: 202, date: now - 3600, chat: FORUM, from: ALICE, text: "2", message_thread_id: 200, is_topic_message: true, reply_to_message: { message_id: 201, date: now - 3600, chat: FORUM, from: BOB, text: "1" } } });
// Тема, про створення якої бот не знав: назву дізнається з посилання на перше повідомлення теми.
await send({ message: { message_id: 301, date: now - 3600, chat: FORUM, from: BOB, text: "3", message_thread_id: 300, is_topic_message: true, reply_to_message: created(300, "Футбол", 0xffd67e) } });
await send({ message: { message_id: 203, date: now - 3600, chat: FORUM, from: BOB, text: "у загальній" } });
// Альбом у темі — одне повідомлення.
for (const id of [204, 205]) {
  await send({ message: { message_id: id, date: now - 3600, chat: FORUM, from: BOB, photo: [{}], media_group_id: "t-album", message_thread_id: 200, is_topic_message: true, reply_to_message: created(200, "Мемчики", 0x6fb9f0) } });
}
await send({ message: { message_id: 206, date: now - 1800, chat: FORUM, from: ALICE, message_thread_id: 300, is_topic_message: true, forum_topic_edited: { name: "Футбол ⚽" } } });
// Наступне повідомлення теми знову посилається на створення зі старою назвою — назва не відкочується.
await send({ message: { message_id: 302, date: now - 1200, chat: FORUM, from: BOB, text: "4", message_thread_id: 300, is_topic_message: true, reply_to_message: created(300, "Футбол", 0xffd67e) } });

s = await stats(BOB);
check("група стала форумом", s?.forum === true, JSON.stringify(s?.forum));
check(
  "тиждень: теми Мемчики 3 (2 учасники), Футбол ⚽ 2, Загальна 1; службові не рахуються, назва не відкочується",
  JSON.stringify(s?.periods?.week?.group?.topics?.map((t) => [t[0], t[1], t[2], t[3]])) ===
    JSON.stringify([[200, "Мемчики", 3, 2], [300, "Футбол ⚽", 2, 1], [1, "Загальна", 1, 1]]),
  JSON.stringify(s?.periods?.week?.group?.topics),
);
check("колір значка теми з Telegram", s?.periods?.week?.group?.topics?.[0]?.[4] === 0x6fb9f0, JSON.stringify(s?.periods?.week?.group?.topics?.[0]));
check(
  "Андрій бачить свої теми: Мемчики 2, Футбол ⚽ 2, Загальна 1",
  JSON.stringify(s?.periods?.week?.me?.topics?.map((t) => [t[1], t[2]])) === JSON.stringify([["Мемчики", 2], ["Футбол ⚽", 2], ["Загальна", 1]]),
  JSON.stringify(s?.periods?.week?.me?.topics),
);
check("повідомлення в темах рахуються і в загальній статистиці", s?.periods?.week?.group?.msgs === 3 + 6, JSON.stringify(s?.periods?.week?.group));

// Імпорт: тема з експорту (topic_created + ланцюжок відповідей), «Загальна» і дописування теми вже записаним повідомленням.
const TOPIC_EXPORT = {
  name: "Тестова група",
  type: "private_supergroup",
  id: 1000000001,
  messages: [
    { id: 400, type: "service", date_unixtime: String(now - 20 * DAY), actor: "Олена", actor_id: "user1", action: "topic_created", title: "Кіно" },
    msg(401, 20, "user2", "Андрій", { reply_to_message_id: 400 }),
    msg(402, 20, "user3", "Марія", { reply_to_message_id: 401 }),
    msg(403, 20, "user3", "Марія"),
    { id: 404, type: "service", date_unixtime: String(now - 19 * DAY), actor: "Олена", actor_id: "user1", action: "topic_edit", new_title: "Кіно і серіали", reply_to_message_id: 400 },
    msg(405, 19, "user2", "Андрій", { reply_to_message_id: 9999 }), // відповідь на видалене — тема невідома
    msg(203, 0, "user2", "Андрій"), // уже записане ботом у «Загальній» — не змінюється
    msg(102, 0, "user2", "Андрій", { reply_to_message_id: 400 }), // записане ботом до тем — тема дописується
  ],
};
const tp = parseExport(TOPIC_EXPORT, GROUP.id);
check("експорт: назва теми після перейменування", JSON.stringify(tp.topics) === JSON.stringify([[400, "Кіно і серіали", null]]), JSON.stringify(tp.topics));
check(
  "експорт: тема за ланцюжком відповідей, без відповіді — Загальна, на видалене — невідома",
  JSON.stringify(tp.messages.map((m) => [m[0], m[4]])) === JSON.stringify([[401, 400], [402, 400], [403, 1], [405, null], [203, 1], [102, 400]]),
  JSON.stringify(tp.messages.map((m) => [m[0], m[4]])),
);
check("експорт без тем: тема не вказується", parseExport(EXPORT, GROUP.id).messages.every((m) => m[4] === null && m.length === 5));
// Тема, створена до початку експорту (як «Ігрульки»): її створення у файлі немає, але на нього посилається багато відповідей.
const OLD_TOPIC_EXPORT = {
  ...TOPIC_EXPORT,
  messages: [
    TOPIC_EXPORT.messages[0],
    ...Array.from({ length: 20 }, (_, i) => msg(800 + i, 5, "user2", "Андрій", { reply_to_message_id: i ? 799 + i : 7000 })),
    msg(830, 5, "user3", "Марія", { reply_to_message_id: 8000 }),
  ],
};
const op = parseExport(OLD_TOPIC_EXPORT, GROUP.id);
check(
  "експорт: стара тема (20+ відповідей на відсутнє повідомлення) — своя тема, поодинока відповідь на видалене — невідома",
  JSON.stringify(op.oldTopics) === "[7000]" && op.messages.filter((m) => m[4] === 7000).length === 20 && op.messages.find((m) => m[0] === 830)?.[4] === null,
  JSON.stringify({ old: op.oldTopics, m: op.messages.map((m) => [m[0], m[4]]) }),
);
r = await call("/api/import", ALICE, { method: "POST", body: { messages: [[1, 1, 1, null, "x"]], reactions: [], senders: [] } });
check("неправильна тема — 400", r.status === 400, r.text);
r = await call("/api/import", ALICE, { method: "POST", body: [...chunks(tp)][0] });
check("імпорт з темами: додано 4 повідомлення", r.status === 200 && r.json?.added === 4, r.text);
s = await stats(BOB);
const allTopics = Object.fromEntries((s?.periods?.all?.group?.topics ?? []).map((t) => [t[1], t[2]]));
check("весь час: Кіно і серіали 3 (з дописаною темою), Загальна 2", allTopics["Кіно і серіали"] === 3 && allTopics["Загальна"] === 2, JSON.stringify(s?.periods?.all?.group?.topics));
check("тиждень: Мемчики далі перші, у Кіно і серіали 1 дописане", s?.periods?.week?.group?.topics?.[0]?.[2] === 3 && s.periods.week.group.topics.some((t) => t[1] === "Кіно і серіали" && t[2] === 1), JSON.stringify(s?.periods?.week?.group?.topics));

// ---------- Сторіс ----------
console.log("Картинка для сторіс");
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
r = await call("/api/story", BOB, { method: "POST", body: jpeg, type: "image/jpeg" });
check("картинку збережено", r.status === 200 && /\/story\/[0-9a-f]{32}\.jpg$/.test(r.json?.url ?? ""), r.text);
if (r.json?.url) {
  const img = await fetch(r.json.url);
  const bytes = new Uint8Array(await img.arrayBuffer());
  check("картинка відкривається за посиланням без входу", img.status === 200 && img.headers.get("Content-Type") === "image/jpeg" && bytes.length === jpeg.length, img.status);
}
r = await call("/api/story", BOB, { method: "POST", body: "not an image", type: "image/jpeg" });
check("не JPEG — 400", r.status === 400, r.text);
r = await call("/api/story", GUEST, { method: "POST", body: jpeg, type: "image/jpeg" });
check("не учасник не може зберегти картинку — 403", r.status === 403, r.status);

// ---------- Нагороди ----------
console.log("Нагороди");
s = await stats(ALICE);
const holders = (award) => (s?.awards?.[award] ?? []).map((h) => h[0]).sort((x, y) => x - y);
check(
  "«Не писати тиждень»: Олена, Андрій, Марія, Новенька (7+ днів тиші), канал — ні",
  JSON.stringify(holders("silent")) === "[1,2,3,4]",
  JSON.stringify(s?.awards),
);
check("«Вогники від усіх» і «Лівнути з бесіди»: поки ніхто", holders("fire").length === 0 && holders("left").length === 0, JSON.stringify(s?.awards));
const weekMsgs = s?.periods?.week?.group?.msgs;
await react(GROUP, BOB, 100, ["👍"], ["👍", "🔥"]);
s = await stats(ALICE);
check("🔥 лише від Андрія — ще не від усіх живих активних (Марія теж)", holders("fire").length === 0, JSON.stringify(s?.awards?.fire));
await react(GROUP, CAROL, 100, ["❤"], ["❤", "🔥"]);
s = await stats(ALICE);
check(
  "🔥 від Андрія і Марії — Олена отримала «Вогники від усіх»",
  JSON.stringify(holders("fire")) === "[1]" && s.awards.fire[0][1] === "Олена" && s.awards.fire[0][2] > 0,
  JSON.stringify(s?.awards?.fire),
);
// Олена видалила Андрія з групи — це не «лівнув»; Марія вийшла сама.
await send({ message: { message_id: 960, date: now - 60, chat: GROUP, from: ALICE, left_chat_member: BOB } });
await send({ message: { message_id: 961, date: now - 30, chat: GROUP, from: CAROL, left_chat_member: CAROL } });
s = await stats(BOB);
check("Марія вийшла сама — «Лівнути з бесіди»; видаленого адміном Андрія не рахуємо", JSON.stringify(holders("left")) === "[3]" && s.awards.left[0][2] === now - 30, JSON.stringify(s?.awards?.left));
check("отримана нагорода лишається: Олена досі з вогниками, хоч Марія вже вийшла", JSON.stringify(holders("fire")) === "[1]", JSON.stringify(s?.awards?.fire));
check("вихід з групи не рахується як повідомлення", s?.periods?.week?.group?.msgs === weekMsgs, JSON.stringify(s?.periods?.week?.group));
await send({ message: { message_id: 962, date: now - 20, chat: GROUP, from: ALICE, new_chat_members: [CAROL, { id: 53, is_bot: true, first_name: "Бот" }] } });
s = await stats(ALICE);
check("Марія повернулася — «Блудний вершок»", JSON.stringify(holders("prodigal")) === "[3]" && s.awards.prodigal[0][2] === now - 20, JSON.stringify(s?.awards?.prodigal));
check("вхід у групу не рахується як повідомлення", s?.periods?.week?.group?.msgs === weekMsgs, JSON.stringify(s?.periods?.week?.group));

const LEAVE_EXPORT = {
  name: "Тестова група",
  type: "private_supergroup",
  id: 1000000001,
  messages: [
    { id: 600, type: "service", date_unixtime: String(now - 65 * DAY), actor: "Новенька", actor_id: "user4", action: "remove_members", members: ["Новенька"] },
    { id: 601, type: "service", date_unixtime: String(now - 64 * DAY), actor: "Олена", actor_id: "user1", action: "remove_members", members: ["Андрій"] },
    { id: 603, type: "service", date_unixtime: String(now - 64 * DAY), actor: "Тихий", actor_id: "user5", action: "remove_members", members: ["Тихий"] },
    { id: 604, type: "service", date_unixtime: String(now - 63 * DAY), actor: "Олена", actor_id: "user1", action: "invite_members", members: ["Новенька"] },
    { id: 605, type: "service", date_unixtime: String(now - 62 * DAY), actor: "Тихий", actor_id: "user5", action: "join_group_by_link" },
    msg(602, 64, "user4", "Новенька", {
      reactions: [{ type: "emoji", count: 2, emoji: "🔥", recent: [{ from: "Андрій", from_id: "user2" }, { from: "Новенька", from_id: "user4" }] }],
    }),
  ],
};
const lp = parseExport(LEAVE_EXPORT, GROUP.id);
check(
  "експорт: самі вийшли Новенька і Тихий; видалення адміном — ні",
  JSON.stringify(lp.leaves) === JSON.stringify([[4, now - 65 * DAY], [5, now - 64 * DAY]]),
  JSON.stringify(lp.leaves),
);
check("експорт: 🔥 від Андрія Новенькій, власний — ні", JSON.stringify(lp.fires) === JSON.stringify([[4, 2, now - 64 * DAY]]), JSON.stringify(lp.fires));
check("експорт: хто зайшов (додали або за посиланням)", JSON.stringify(lp.joins) === JSON.stringify([[4, now - 63 * DAY], [5, now - 62 * DAY]]), JSON.stringify(lp.joins));
const leaveChunk = [...chunks(lp)][0];
check("ім'я Тихого (нічого не писав) іде разом з виходом", leaveChunk.senders.some(([id, n]) => id === 5 && n === "Тихий"), JSON.stringify(leaveChunk.senders));
r = await call("/api/import", ALICE, { method: "POST", body: { messages: [], reactions: [], senders: [], leaves: [["x", 1]] } });
check("неправильний вихід — 400", r.status === 400, r.text);
r = await call("/api/import", ALICE, { method: "POST", body: leaveChunk });
check("імпорт з виходами і вогниками: 200, додано 1 повідомлення", r.status === 200 && r.json?.added === 1, r.text);
r = await call("/api/import", ALICE, { method: "POST", body: leaveChunk });
check("повторний імпорт виходів нічого не пише", r.json?.added === 0 && r.json.written === 0, r.text);
s = await stats(ALICE);
check(
  "виходи з історії — «Лівнути з бесіди»: Новенька і Тихий першими, потім Марія",
  JSON.stringify((s?.awards?.left ?? []).map((h) => h[1])) === JSON.stringify(["Новенька", "Тихий", "Марія"]),
  JSON.stringify(s?.awards?.left),
);
check(
  "«Блудний вершок» з історії: Новенька знову написала, Тихий зайшов за посиланням",
  JSON.stringify((s?.awards?.prodigal ?? []).map((h) => h[1])) === JSON.stringify(["Новенька", "Тихий", "Марія"]) && s.awards.prodigal[1][2] === now - 62 * DAY,
  JSON.stringify(s?.awards?.prodigal),
);

// ---------- Боти ----------
console.log("Боти");
const before = (await stats(ALICE))?.periods;
const BOT_EXPORT = {
  name: "Тестова група",
  type: "private_supergroup",
  id: 1000000001,
  messages: [
    msg(700, 2, "user50", "Цитатник", { inline_bot_buttons: buttons, reactions: [{ type: "emoji", count: 3, emoji: "😂" }] }),
    msg(701, 2, "user50", "Цитатник"),
    msg(702, 2, "user51", "Тихий бот", { reactions: [{ type: "emoji", count: 2, emoji: "🔥", recent: [{ from: "Олена", from_id: "user1" }, { from: "Андрій", from_id: "user2" }] }] }),
  ],
};
const botChunk = [...chunks(parseExport(BOT_EXPORT, GROUP.id))][0];
r = await call("/api/import", ALICE, { method: "POST", body: { ...botChunk, bots: [[0, "x"]] } });
check("неправильний бот — 400", r.status === 400, r.text);
r = await call("/api/import", ALICE, { method: "POST", body: botChunk });
check("імпорт з ботами: записано лише повідомлення бота без кнопок", r.status === 200 && r.json?.added === 1, r.text);
await message(GROUP, { id: 52, is_bot: true, first_name: "Живий бот" }, 980, now - 20);
s = await stats(ALICE);
const ids = (p) => (p?.group?.rating ?? []).map((x) => x[0]);
check(
  "боти не рахуються: повідомлень і реакцій стільки ж, у рейтингу їх немає",
  ["week", "all"].every((k) => s?.periods?.[k]?.group?.msgs === before?.[k]?.group?.msgs && s.periods[k].group.reacts === before[k].group.reacts) &&
    ["week", "all"].every((k) => ![50, 51, 52].some((id) => ids(s.periods[k]).includes(id))),
  JSON.stringify({ before: pick(before?.all?.group), after: pick(s?.periods?.all?.group), rating: s?.periods?.all?.group?.rating }),
);
check("бот не отримує нагород", ![50, 51, 52].some((id) => Object.values(s?.awards ?? {}).some((list) => list.some((h) => h[0] === id))), JSON.stringify(s?.awards));
// Акаунт, яким керує програма: для Telegram це людина, але в базі він уже позначений ботом — позначка лишається.
await message(GROUP, { id: 50, is_bot: false, first_name: "Цитатник" }, 981, now - 10);
s = await stats(ALICE);
check(
  "живе повідомлення не знімає позначку бота",
  s?.periods?.week?.group?.msgs === before?.week?.group?.msgs && !ids(s.periods.week).includes(50),
  JSON.stringify({ before: pick(before?.week?.group), after: pick(s?.periods?.week?.group) }),
);

// ---------- Перехід у супергрупу ----------
console.log("Перехід звичайної групи в супергрупу");
await message(OLD_GROUP, CAROL, 900, now - 3600);
await react(OLD_GROUP, ALICE, 900, [], ["🎉"]);
await message(OLD_GROUP, ALICE, 901, now, { migrate_to_chat_id: GROUP.id, text: undefined });
s = await stats(CAROL);
check(
  "статистика по днях перенеслась: Марія +1 повідомлення і +1 реакція цього тижня",
  JSON.stringify(pick(s?.periods?.week?.me)) === '{"msgs":1,"reacts":1}' && s.periods.week.group.members === 3,
  JSON.stringify(s?.periods?.week?.me),
);

// ---------- Нагороди з перегляду повідомлень ----------
console.log("Нагороди з перегляду повідомлень");
{
  const st = emptyScan();
  // 03:00 за Києвом (UTC+2 узимку, UTC+3 улітку) за 30 днів до сьогодні.
  const base = Math.floor((now - 30 * DAY) / DAY) * DAY;
  const kyiv3 = [0, 1, 2].map((h) => base + h * 3600).find((t) => new Date(t * 1000).toLocaleString("en-GB", { timeZone: "Europe/Kyiv", hour: "2-digit", hour12: false }) === "03");
  let id = 1;
  const row = (a, d, extra = {}) => ({ id: id++, a, d, t: null, g: null, x: 0, ...extra });
  const rows = [row(1, kyiv3 - 2 * DAY, { x: 1 })];
  for (let i = 0; i < 30; i++) rows.push(row(7, kyiv3 + i * 60)); // 30 нічних поспіль без реакцій, після двох діб тиші
  rows.push(row(50, kyiv3 + 1900)); // бот не перебиває монолог
  rows.push(row(8, kyiv3 + 2000, { x: 1 }), row(8, kyiv3 + 2001, { g: "al", x: 0 }), row(8, kyiv3 + 2002, { g: "al", x: 0 }));
  const earned = scan(st, rows, new Set([50]));
  const got = (award) => earned.filter((e) => e[1] === award).map((e) => [e[0], e[2]]);
  check("«Некромант»: першим написав після доби тиші", JSON.stringify(got("necro")) === JSON.stringify([[7, kyiv3]]), JSON.stringify(earned));
  check("«Монолог» на 15-му повідомленні поспіль", JSON.stringify(got("mono")) === JSON.stringify([[7, kyiv3 + 14 * 60]]), JSON.stringify(earned));
  check("«Голос у порожнечу» на 20-му без реакцій", JSON.stringify(got("void")) === JSON.stringify([[7, kyiv3 + 19 * 60]]), JSON.stringify(earned));
  check("«Нічна зміна» на 30-му нічному", JSON.stringify(got("night")) === JSON.stringify([[7, kyiv3 + 29 * 60]]), JSON.stringify(earned));
  const y = st.years[String(new Date((kyiv3 + 7200) * 1000).getUTCFullYear())];
  check("рекорди року: монолог 30, нічні, години", y?.mono?.[0] === 7 && y.mono[1] === 30 && y.night[7] === 30 && y.hours[3] >= 30, JSON.stringify(y));
  const again = scan(st, [row(7, kyiv3 + 4000)], new Set());
  check("нагороду дає лише перший раз, стан зберігається між переглядами", again.length === 0 && st.cursor === id - 1, JSON.stringify({ again, cursor: st.cursor }));
  const album = scan(emptyScan(), Array.from({ length: 25 }, (_, i) => ({ id: i + 1, a: 9, d: kyiv3 + i, t: 5, g: "one", x: 0 })), new Set());
  check("альбом — одне повідомлення (ні монологу, ні порожнечі)", album.length === 0, JSON.stringify(album));

  const today = dayOf(now);
  const monthStart = (back) => { const d = new Date(now * 1000); return dayOf(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 10) / 1000); };
  const ghostDay = monthStart(2);
  const ga = currentAwards(
    [{ day: monthStart(3), author_id: 11, cnt: 5 }, { day: monthStart(1), author_id: 11, cnt: 3 }, { day: ghostDay, author_id: 12, cnt: 1 }],
    [], [], today,
    [{ day: ghostDay, reactor_id: 11, reaction: "❤", cnt: 20 }, { day: ghostDay, reactor_id: 12, reaction: "❤", cnt: 30 }, { day: monthStart(0), reactor_id: 13, reaction: "❤", cnt: 40 }],
  ).filter((e) => e[1] === "ghost");
  check("«Привид»: місяць без повідомлень, але 20+ реакцій (поточний місяць ще не рахується)", JSON.stringify(ga.map((e) => e[0])) === "[11]", JSON.stringify(ga));
}

// Живий монолог через API: 15 повідомлень поспіль у групі.
for (let i = 0; i < 15; i++) await message(GROUP, { id: 7, is_bot: false, first_name: "Говорун" }, 2000 + i, now - 300 + i);
s = await stats(ALICE);
check("«Монолог» з живих повідомлень видно в нагородах", (s?.awards?.mono ?? []).some((h) => h[0] === 7 && h[1] === "Говорун"), JSON.stringify(s?.awards?.mono));
check("«Монолог» є і в нагородах року", (s?.groupWrap?.awards ?? []).some(([a, list]) => a === "mono" && list.some((h) => h[0] === 7)), JSON.stringify(s?.groupWrap?.awards));
check("рекорд монологу в підсумку року", s?.groupWrap?.records?.mono?.[0] === 7 && s.groupWrap.records.mono[1] >= 15, JSON.stringify(s?.groupWrap?.records));

telegram.close();
console.log(failures === 0 ? "\nУсе гаразд." : `\nПомилок: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
