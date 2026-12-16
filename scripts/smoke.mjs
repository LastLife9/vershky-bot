// Локальна перевірка: імітує групу і канал, надсилаючи боту вигадані оновлення, і звіряє підсумки.
// Потрібен запущений `npm run dev` і чиста локальна база.
//
//   npm run smoke                 — повний сценарій; сервер з SILENT=false (див. .dev.vars.example)
//   npm run smoke -- --check-only — лише звірка підсумків (наприклад, після sql/recount.sql)
//   npm run smoke -- --silent     — перевірка тихого режиму; сервер з SILENT=true
//
// SMOKE_PERSIST_TO — папка локальної бази, якщо npm run dev запущено з --persist-to.

import { loadStats } from "./stats.mjs";

const BASE = process.env.SMOKE_URL ?? "http://127.0.0.1:8787";
const PERSIST_TO = process.env.SMOKE_PERSIST_TO;
const SECRET = "local-test-secret";
const argv = process.argv.slice(2);
const checkOnly = argv.includes("--check-only");
const silentMode = argv.includes("--silent");

const GROUP = { id: -1001000000001, type: "supergroup", title: "Тестова група" };
const OLD_GROUP = { id: -500, type: "group", title: "Стара група" };
const NEW_GROUP = { id: -1001000000009, type: "supergroup", title: "Стара група" };
const LINKED_CHANNEL = { id: -1002000000001, type: "channel", title: "Канал" };
const CHANNEL = { id: -1003000000001, type: "channel", title: "Вершки тест" };
const ALICE = { id: 1, is_bot: false, first_name: "Олена" };
const BOB = { id: 2, is_bot: false, first_name: "Андрій", last_name: "К." };
const CAROL = { id: 3, is_bot: false, first_name: "Марія" };
const ANON_ADMIN_BOT = { id: 1087968824, is_bot: true, first_name: "Group", username: "GroupAnonymousBot" };

let updateId = 1000;
let failures = 0;

async function post(update, secret = SECRET) {
  const res = await fetch(`${BASE}/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": secret },
    body: JSON.stringify(update),
  });
  const body = await res.text();
  let json = null;
  try {
    json = JSON.parse(body);
  } catch {}
  return { status: res.status, body, json };
}

const send = (update) => post({ update_id: ++updateId, ...update });

const message = (chat, from, message_id, extra = {}) =>
  send({ message: { message_id, date: 1765900000 + message_id, chat, from, text: "привіт", ...extra } });

const command = (chat, from, message_id, text) =>
  message(chat, from, message_id, { text, entities: [{ type: "bot_command", offset: 0, length: text.length }] });

const emoji = (e) => ({ type: "emoji", emoji: e });

const react = (chat, user, message_id, oldR, newR) =>
  send({
    message_reaction: {
      chat,
      message_id,
      user,
      date: 1765901000,
      old_reaction: oldR.map(emoji),
      new_reaction: newR.map(emoji),
    },
  });

const channelPost = (chat, message_id, extra = {}) =>
  send({
    channel_post: { message_id, date: 1765900000 + message_id, chat, sender_chat: chat, text: "допис", ...extra },
  });

/** reactions: [[емодзі або об'єкт ReactionType, кількість], ...] */
const reactCount = (chat, message_id, reactions) =>
  send({
    message_reaction_count: {
      chat,
      message_id,
      date: 1765902000,
      reactions: reactions.map(([type, total_count]) => ({
        type: typeof type === "string" ? emoji(type) : type,
        total_count,
      })),
    },
  });

function check(name, condition, details) {
  if (condition) {
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.log(`  ✗ ${name}`);
    if (details !== undefined) console.log(`    ${String(details).replace(/\n/g, "\n    ")}`);
  }
}

async function expectOk(name, promise) {
  const res = await promise;
  check(name, res.status === 200 && res.body === "ok", `${res.status} ${res.body}`);
}

function finish() {
  console.log(failures === 0 ? "\nУсе гаразд." : `\nПомилок: ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
}

if (silentMode) {
  console.log("Тихий режим");
  await expectOk("/start в особистих — без відповіді", command({ id: 1, type: "private" }, ALICE, 1, "/start"));
  await expectOk("/stats у групі — без відповіді", command(GROUP, BOB, 900, "/stats"));
  await expectOk("/me@test_stats_bot у групі — без відповіді", command(GROUP, BOB, 901, "/me@test_stats_bot"));
  finish();
}

if (!checkOnly) {
  console.log("Безпека");
  const wrong = await post({ update_id: 1, message: { message_id: 1, date: 1, chat: GROUP, from: ALICE } }, "wrong");
  check("чужий секрет відхиляється (403)", wrong.status === 403, wrong.status);

  console.log("Група: повідомлення");
  await expectOk("Олена пише #100", message(GROUP, ALICE, 100));
  await expectOk("Андрій пише #101", message(GROUP, BOB, 101));
  await expectOk("Олена пише #102", message(GROUP, ALICE, 102));
  await expectOk("повторна доставка #102 (не має подвоїтись)", message(GROUP, ALICE, 102));
  await expectOk("службове повідомлення не рахується", message(GROUP, BOB, 103, { new_chat_members: [CAROL], text: undefined }));
  await expectOk(
    "автопересилання з каналу не рахується",
    message(GROUP, undefined, 104, { sender_chat: LINKED_CHANNEL, is_automatic_forward: true }),
  );
  await expectOk("анонімний адмін пише від імені групи #105", message(GROUP, ANON_ADMIN_BOT, 105, { sender_chat: GROUP }));
  await expectOk("команда іншому боту рахується як звичайне повідомлення", command(GROUP, BOB, 106, "/stats@other_bot"));
  await expectOk("невідома команда рахується як повідомлення", command(GROUP, CAROL, 107, "/roll"));

  console.log("Група: реакції");
  await expectOk("Андрій ставить 👍 на #100", react(GROUP, BOB, 100, [], ["👍"]));
  await expectOk("Андрій додає 🔥 на #100", react(GROUP, BOB, 100, ["👍"], ["👍", "🔥"]));
  await expectOk("Марія ставить ❤ на #100", react(GROUP, CAROL, 100, [], ["❤"]));
  await expectOk("повторна доставка реакції Марії", react(GROUP, CAROL, 100, [], ["❤"]));
  await expectOk("Олена реагує на своє #100 (не рахується)", react(GROUP, ALICE, 100, [], ["👍"]));
  await expectOk("Олена ставить 🔥 на #101", react(GROUP, ALICE, 101, [], ["🔥"]));
  await expectOk("Андрій знімає всі реакції з #100", react(GROUP, BOB, 100, ["👍", "🔥"], []));
  await expectOk("реакція на невідоме повідомлення #50", react(GROUP, CAROL, 50, [], ["👍"]));
  await expectOk("Андрій ставить 🎉 на #105 (анонімний адмін)", react(GROUP, BOB, 105, [], ["🎉"]));
  await expectOk("Олена ставить 😁 на #107 Марії", react(GROUP, ALICE, 107, [], ["😁"]));
  await expectOk("анонімні підсумки реакцій у групі ігноруються", reactCount(GROUP, 100, [["👍", 10]]));

  console.log("Група: перехід у супергрупу");
  await expectOk("Олена пише у звичайній групі", message(OLD_GROUP, ALICE, 1));
  await expectOk("Андрій ставить 👍", react(OLD_GROUP, BOB, 1, [], ["👍"]));
  await expectOk(
    "група стає супергрупою",
    message(OLD_GROUP, ALICE, 2, { migrate_to_chat_id: NEW_GROUP.id, text: undefined }),
  );

  console.log("Особисті повідомлення");
  const start = await command({ id: 1, type: "private", first_name: "Олена" }, ALICE, 1, "/start");
  check("/start в особистих повертає довідку (SILENT=false)", start.json?.text?.includes("/stats"), start.body);
  await expectOk("звичайне повідомлення в особистих ігнорується", message({ id: 1, type: "private" }, ALICE, 2));

  console.log("Канал: дописи");
  await expectOk("допис #10 з підписом «Олена»", channelPost(CHANNEL, 10, { author_signature: "Олена" }));
  await expectOk("допис #11 з підписом «Андрій»", channelPost(CHANNEL, 11, { author_signature: "Андрій" }));
  for (const id of [12, 13, 14]) {
    await expectOk(
      `альбом «Олени», частина #${id}`,
      channelPost(CHANNEL, id, { author_signature: "Олена", media_group_id: "album-1", text: undefined, photo: [{}] }),
    );
  }
  await expectOk("допис #15 без підпису (зараховується каналу)", channelPost(CHANNEL, 15));
  await expectOk(
    "службовий допис (закріплення) не рахується",
    channelPost(CHANNEL, 16, { pinned_message: { message_id: 10 }, text: undefined }),
  );
  await expectOk("допис #17 з профілем автора (from)", channelPost(CHANNEL, 17, { from: CAROL }));
  await expectOk("повторна доставка #10", channelPost(CHANNEL, 10, { author_signature: "Олена" }));
  await expectOk(
    "допис «/stats» у каналі — бот не відповідає, рахується як допис",
    channelPost(CHANNEL, 18, {
      author_signature: "Андрій",
      text: "/stats",
      entities: [{ type: "bot_command", offset: 0, length: 6 }],
    }),
  );

  console.log("Канал: анонімні реакції");
  await expectOk("#10: 👍3 ❤1", reactCount(CHANNEL, 10, [["👍", 3], ["❤", 1]]));
  await expectOk("#10: 👍2 ❤1 🔥1 (хтось змінив 👍 на 🔥)", reactCount(CHANNEL, 10, [["👍", 2], ["❤", 1], ["🔥", 1]]));
  await expectOk("повторна доставка того самого стану #10", reactCount(CHANNEL, 10, [["👍", 2], ["❤", 1], ["🔥", 1]]));
  await expectOk("альбом #12: 👍1", reactCount(CHANNEL, 12, [["👍", 1]]));
  await expectOk(
    "#11: ⭐ платні 2 і кастомне емодзі 1",
    reactCount(CHANNEL, 11, [
      [{ type: "paid" }, 2],
      [{ type: "custom_emoji", custom_emoji_id: "5368324170671202286" }, 1],
    ]),
  );
  await expectOk("#15: 👍4", reactCount(CHANNEL, 15, [["👍", 4]]));
  await expectOk("#15: усі реакції зняли", reactCount(CHANNEL, 15, []));
  await expectOk("реакції на невідомий допис #99", reactCount(CHANNEL, 99, [["👍", 5]]));
}

console.log("Підсумки: група");
const stats = await command(GROUP, BOB, 200, "/stats");
const text = stats.json?.text ?? "";
// Однакові показники сортуються за ім'ям, тому Андрій іде перед Оленою.
const expected = [
  "1. <b>Андрій К.</b> — 2 повідомлення · 1 реакція",
  "      🔥 1",
  "2. <b>Олена</b> — 2 повідомлення · 1 реакція",
  "      ❤ 1",
  "3. <b>Марія</b> — 1 повідомлення · 1 реакція",
  "      😁 1",
  "4. <b>Тестова група</b> — 1 повідомлення · 1 реакція",
  "      🎉 1",
];
check(
  "відповідь /stats — sendMessage у ту саму групу",
  stats.json?.method === "sendMessage" && stats.json?.chat_id === GROUP.id,
  stats.body,
);
check("/stats містить очікувані рядки в правильному порядку", text.includes(expected.join("\n")), text);
check("/stats не містить зайвих учасників", (text.match(/^\d+\. /gm) ?? []).length === 4, text);

const me = await command(GROUP, BOB, 201, "/me@test_stats_bot");
check(
  "/me@test_stats_bot для Андрія",
  me.json?.text?.includes("Повідомлень: 2 (місце 1 з 4)") && me.json.text.includes("Отримано реакцій: 1\n🔥 1"),
  me.body,
);

const migrated = await command(NEW_GROUP, ALICE, 10, "/stats");
check(
  "статистика перенеслась у супергрупу",
  migrated.json?.text?.includes("1. <b>Олена</b> — 1 повідомлення · 1 реакція\n      👍 1"),
  migrated.body,
);

const old = await command(OLD_GROUP, ALICE, 3, "/stats");
check("у старій групі даних не лишилось", old.json?.text?.startsWith("Поки що немає даних"), old.body);

console.log("Підсумки: канал (через npm run stats)");
const all = loadStats({ local: true, persistTo: PERSIST_TO });
const channel = all.find((c) => c.id === CHANNEL.id);
check("канал є в статистиці з назвою і типом", channel?.title === CHANNEL.title && channel?.type === "channel", JSON.stringify(channel));

const normalize = (authors) =>
  JSON.stringify(
    (authors ?? []).map((a) => ({
      name: a.name,
      messages: a.messages,
      reactions: Object.fromEntries(Object.entries(a.reactions).sort(([x], [y]) => x.localeCompare(y))),
    })),
  );
const expectedChannel = [
  { name: "Олена", messages: 2, reactions: { "❤": 1, "👍": 3, "🔥": 1 } },
  { name: "Андрій", messages: 2, reactions: { "⭐": 2, "🧩": 1 } },
  { name: "Вершки тест", messages: 1, reactions: {} },
  { name: "Марія", messages: 1, reactions: {} },
];
check(
  "автори, дописи (альбом = 1) і реакції в каналі",
  normalize(channel?.authors) === normalize(expectedChannel),
  `отримано:  ${normalize(channel?.authors)}\nочікувано: ${normalize(expectedChannel)}`,
);

const group = all.find((c) => c.id === GROUP.id);
check("група в npm run stats має назву", group?.title === GROUP.title && group?.type === "supergroup", JSON.stringify(group));

const migratedChat = all.find((c) => c.id === NEW_GROUP.id);
check(
  "назва групи перенеслась у супергрупу",
  migratedChat?.title === OLD_GROUP.title && migratedChat?.since !== null && !all.some((c) => c.id === OLD_GROUP.id),
  JSON.stringify(migratedChat),
);

finish();
