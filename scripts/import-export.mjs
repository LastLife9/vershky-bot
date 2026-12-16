// Імпорт експорту Telegram Desktop (result.json) прямо в базу D1 через wrangler — те саме, що ⚙️ у Mini App,
// але з комп'ютера, без Telegram.
//
//   npm run import -- <шлях до result.json> --dry-run      показати, що в файлі, нічого не записуючи
//   npm run import -- <шлях до result.json>                імпортувати в базу Cloudflare
//   npm run import -- <файл> --local [--persist-to <тека>] імпортувати в локальну базу
//   npm run import -- <файл> --max-files 1                 записати лише першу частину (перевірка)
//   npm run import -- <файл> --daily-rows 1000000          інший добовий ліміт (на платному плані Workers)
//
// Імпортує від найновіших повідомлень до найстаріших, разом з виходами й входами в групу, вогниками
// і тим, хто ставив реакції (для «Поставили» і нагород). Повторний запуск з новішою версією розбору
// дописує те, чого бракує: теми, створені до початку експорту, і поставлені реакції вже записаним повідомленням.
//
// Записує не більше 60 000 рядків за добу (UTC), спільно з імпортом через Mini App, щоб лишити запас
// безкоштовного ліміту D1 для живих оновлень. Велику історію запускайте кілька днів поспіль з тим самим файлом:
// уже імпортовані повідомлення пропускаються.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomInt } from "node:crypto";
import { parseExport, chunks } from "../public/app/import.js";

// На платному плані Workers (без добового ліміту D1) можна підняти: --daily-rows 1000000.
const IMPORT_DAILY_ROWS = Number(process.argv.includes("--daily-rows") ? process.argv[process.argv.indexOf("--daily-rows") + 1] : 60_000);
const MESSAGES_PER_FILE = 1200;
if (!(IMPORT_DAILY_ROWS > 0)) {
  console.error("--daily-rows: потрібне додатне число рядків.");
  process.exit(1);
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const file = args.find((a, i) => !a.startsWith("--") && !["--persist-to", "--group", "--max-files", "--daily-rows"].includes(args[i - 1]));
// Скільки файлів SQL записати за цей запуск (для перевірки на кількох частинах); за замовчуванням — до добового ліміту.
const maxFiles = Number(option("--max-files") ?? Infinity);
if (!file) {
  console.error("Вкажіть шлях до result.json: npm run import -- <файл> [--dry-run] [--local]");
  process.exit(1);
}
const local = flag("--local");
const persistTo = option("--persist-to");
const groupId = Number(option("--group") ?? /"GROUP_ID":\s*"(-?\d+)"/.exec(readFileSync(join(root, "wrangler.jsonc"), "utf8"))?.[1]);
if (!Number.isSafeInteger(groupId)) {
  console.error("Не знайдено GROUP_ID у wrangler.jsonc. Вкажіть --group <id>.");
  process.exit(1);
}

const tmp = mkdtempSync(join(tmpdir(), "tg-import-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

/**
 * Виконує SQL у D1 і повертає масив результатів wrangler --json.
 * Запис іде файлом (--file): у віддаленій базі він повертає лише підсумок («Rows written»), а не рядки.
 * Тому читання (read = true) — через --command: так приходять самі рядки.
 */
function d1(sql, read = false) {
  const where = local ? ["--local", ...(persistTo ? ["--persist-to", persistTo] : [])] : ["--remote"];
  let what;
  if (read) what = ["--command", sql];
  else {
    const path = join(tmp, `q${Date.now()}${randomInt(1e6)}.sql`);
    writeFileSync(path, sql);
    what = ["--file", path];
  }
  const out = execFileSync(
    process.execPath,
    [join(root, "node_modules", "wrangler", "bin", "wrangler.js"), "d1", "execute", "tg-stats", ...where, ...what, "--json"],
    { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, WRANGLER_HIDE_BANNER: "true" } },
  );
  // Перед JSON wrangler друкує хід завантаження файлу.
  const start = out.search(/^\[/m);
  if (start < 0) throw new Error(`wrangler повернув не JSON:\n${out.slice(-2000)}`);
  return JSON.parse(out.slice(start));
}

const rowsOf = (res) => res.flatMap((r) => r.results ?? []);
const writtenOf = (res) =>
  res.reduce((sum, r) => sum + (Number(r.results?.[0]?.["Rows written"]) || Number(r.meta?.rows_written) || 0), 0);
const lit = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const kyivDate = (unix) => new Date((unix + 7200) * 1000).toISOString().slice(0, 10);

// ---------- Розбір ----------
console.log(`Читаю ${file}…`);
const parsed = parseExport(JSON.parse(readFileSync(file, "utf8")), groupId);
if (parsed.error) {
  console.error(
    parsed.error === "wrong_chat"
      ? `Це експорт іншого чату${parsed.title ? ` («${parsed.title}»)` : ""}, а не групи ${groupId}.`
      : `Не вдалося розібрати файл: ${parsed.error}`,
  );
  process.exit(1);
}

const reactionKinds = new Map();
for (const [, key, cnt] of parsed.reactions) reactionKinds.set(key, (reactionKinds.get(key) ?? 0) + cnt);
console.log(`\n«${parsed.title}»: ${kyivDate(parsed.from)} — ${kyivDate(parsed.to)}`);
console.log(`  повідомлень у файлі: ${parsed.messages.length} (дописів з альбомами як одним: ${parsed.posts})`);
console.log(`  реакцій (без реакцій на власні): ${parsed.reactionsTotal}`);
console.log(`  учасників: ${parsed.authors.length}`);
console.log(`  найактивніші: ${parsed.authors.slice(0, 8).map(([n, c]) => `${n} ${c}`).join(" · ")}`);
console.log(
  `  реакції: ${[...reactionKinds].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, c]) => `${k.startsWith("custom:") ? "🧩" : k === "paid" ? "⭐" : k} ${c}`).join(" · ")}`,
);

if (parsed.topics.length) {
  const perTopic = new Map();
  for (const m of parsed.messages) if (m[4] !== null) perTopic.set(m[4], (perTopic.get(m[4]) ?? 0) + 1);
  const named = new Map([[1, "Загальна"], ...parsed.topics.map(([id, name]) => [id, name])]);
  console.log(
    `  теми (${parsed.topics.length}): ${[...perTopic].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([id, n]) => `${named.get(id) ?? `#${id}`} ${n}`).join(" · ")}`,
  );
}

// ---------- Що вже є в базі ----------
const [existingRes, usageRes, givenRes] = [
  d1(`SELECT message_id, topic_id IS NULL AS no_topic FROM messages WHERE chat_id = ${groupId} AND message_id BETWEEN ${parsed.minId} AND ${parsed.maxId};`, true),
  d1(`SELECT rows FROM import_usage WHERE day = '${new Date().toISOString().slice(0, 10)}';`, true),
  d1(`SELECT DISTINCT message_id FROM given_import WHERE chat_id = ${groupId} AND message_id BETWEEN ${parsed.minId} AND ${parsed.maxId};`, true),
];
// Повідомлення, для яких уже записано, хто ставив реакції.
const hasGiven = new Set(rowsOf(givenRes).map((r) => r.message_id));
const givenFor = new Set((parsed.given ?? []).map((g) => g[0]));
const existing = new Set(rowsOf(existingRes).map((r) => r.message_id));
// Повідомлення, які бот записав без теми: імпорт допише їм тему з файлу.
const noTopic = new Set(rowsOf(existingRes).filter((r) => r.no_topic).map((r) => r.message_id));
const needsWork = (m) => !existing.has(m[0]) || (m[4] !== null && noTopic.has(m[0])) || (givenFor.has(m[0]) && !hasGiven.has(m[0]));
let used = Number(rowsOf(usageRes)[0]?.rows) || 0;
const todo = parsed.messages.filter((m) => !existing.has(m[0])).length;
const topicFixes = parsed.messages.filter((m) => existing.has(m[0]) && m[4] !== null && noTopic.has(m[0])).length;
const givenFixes = parsed.messages.filter((m) => existing.has(m[0]) && givenFor.has(m[0]) && !hasGiven.has(m[0])).length;
console.log(`\nУ базі вже є ${existing.size} з цих повідомлень, лишилося імпортувати ${todo}.`);
if (topicFixes) console.log(`Ще ${topicFixes} уже записаним повідомленням буде дописано тему.`);
if (givenFixes) console.log(`Ще ${givenFixes} уже записаним повідомленням буде дописано, хто ставив реакції.`);
if (parsed.oldTopics?.length) console.log(`Теми, створені до початку експорту (за ланцюжками відповідей): ${parsed.oldTopics.join(", ")}.`);
console.log(`Ліміт імпорту на сьогодні: використано ${used} з ${IMPORT_DAILY_ROWS} записів.`);
if (flag("--dry-run")) process.exit(0);

// ---------- Імпорт ----------
// Виходи з групи й вогники (хто кому ставив 🔥) — один раз на кожен запуск, як у Mini App; повторно нічого не пишуть.
// Імена тих, хто вийшов, нічого не написавши, теж беремо звідси.
{
  const leaverNames = [...(parsed.leavers ?? [])].map(([id, name]) => [id, String(name).slice(0, 200)]);
  const written = writtenOf(
    d1(`
INSERT OR IGNORE INTO senders (id, name, username, updated_at)
  SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), NULL, 0 FROM json_each(${lit(JSON.stringify(leaverNames))});
INSERT INTO senders (id, name, username, updated_at, is_bot)
  SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), NULL, 0, 1 FROM json_each(${lit(JSON.stringify(parsed.bots ?? []))}) WHERE true
  ON CONFLICT (id) DO UPDATE SET is_bot = 1 WHERE senders.is_bot IS NULL;
INSERT OR IGNORE INTO leaves (chat_id, user_id, date)
  SELECT ${groupId}, json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(${lit(JSON.stringify(parsed.leaves ?? []))});
INSERT INTO fire_pairs (chat_id, author_id, reactor_id, first_date)
  SELECT ${groupId}, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]')
  FROM json_each(${lit(JSON.stringify(parsed.fires ?? []))}) WHERE json_extract(value, '$[0]') <> json_extract(value, '$[1]')
  ON CONFLICT (chat_id, author_id, reactor_id) DO UPDATE SET first_date = excluded.first_date
  WHERE excluded.first_date < fire_pairs.first_date;
INSERT OR IGNORE INTO joins (chat_id, user_id, date)
  SELECT ${groupId}, json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(${lit(JSON.stringify(parsed.joins ?? []))});
DELETE FROM stats_cache WHERE chat_id = ${groupId};
`),
  );
  if (written > 0) {
    d1(`INSERT INTO import_usage (day, rows) VALUES ('${new Date().toISOString().slice(0, 10)}', ${written}) ON CONFLICT (day) DO UPDATE SET rows = rows + excluded.rows;`);
    used += written;
  }
  console.log(`Виходи з групи: ${parsed.leaves?.length ?? 0}, входи: ${parsed.joins?.length ?? 0}, пар 🔥: ${parsed.fires?.length ?? 0}, ботів: ${parsed.bots?.length ?? 0} · записано рядків: ${written}`);
}

// Частини, де нема чого робити, пропускаємо; решту складаємо у файли по ~MESSAGES_PER_FILE повідомлень.
const pending = [...chunks(parsed)].filter((c) => c.messages.some(needsWork));
const files = [];
for (const c of pending) {
  const last = files.at(-1);
  if (last && last.messages + c.messages.length <= MESSAGES_PER_FILE) {
    last.parts.push(c);
    last.messages += c.messages.length;
  } else files.push({ parts: [c], messages: c.messages.length });
}
// Від найновіших до найстаріших: велика історія йде кілька днів, і так вона весь час без пропуску стикується
// з живими даними — інакше між імпортованим і сьогоднішнім лишалася б «тиша» і хибні «Не писати тиждень».
files.reverse();

function chunkSql(c) {
  // Номер частини: реакції з експорту додаються лише до повідомлень, щойно доданих цією частиною.
  const batch = randomInt(1, 2 ** 47);
  const messages = lit(JSON.stringify(c.messages));
  return `
INSERT OR IGNORE INTO senders (id, name, username, updated_at)
  SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), NULL, 0 FROM json_each(${lit(JSON.stringify(c.senders))});
INSERT OR IGNORE INTO topics (chat_id, topic_id, name, icon_color, updated_at)
  SELECT ${groupId}, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), 0
  FROM json_each(${lit(JSON.stringify(c.topics ?? []))});
INSERT OR IGNORE INTO messages (chat_id, message_id, author_id, date, media_group_id, import_batch, topic_id)
  SELECT ${groupId}, json_extract(value, '$[0]'), json_extract(value, '$[2]'), json_extract(value, '$[1]'),
         json_extract(value, '$[3]'), ${batch}, json_extract(value, '$[4]')
  FROM json_each(${messages});
UPDATE messages SET topic_id = (
    SELECT json_extract(j.value, '$[4]') FROM json_each(${messages}) j WHERE json_extract(j.value, '$[0]') = messages.message_id
  )
  WHERE chat_id = ${groupId} AND topic_id IS NULL AND message_id IN (
    SELECT json_extract(value, '$[0]') FROM json_each(${messages}) WHERE json_extract(value, '$[4]') IS NOT NULL
  );
INSERT OR IGNORE INTO reaction_totals (chat_id, message_id, reaction, cnt)
  SELECT ${groupId}, json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]'), json_extract(j.value, '$[2]')
  FROM json_each(${lit(JSON.stringify(c.reactions))}) j
  WHERE EXISTS (
    SELECT 1 FROM messages m
    WHERE m.chat_id = ${groupId} AND m.message_id = json_extract(j.value, '$[0]') AND m.import_batch = ${batch}
  );
INSERT OR IGNORE INTO given_import (chat_id, message_id, reactor_id, reaction, date)
  SELECT ${groupId}, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]')
  FROM json_each(${lit(JSON.stringify(c.given ?? []))});`;
}

const countSql = `SELECT COUNT(*) AS n FROM messages WHERE chat_id = ${groupId};`;
const before = Number(rowsOf(d1(countSql, true))[0]?.n) || 0;
let perMessage = 12; // оцінка записів на повідомлення до першого справжнього виміру
let done = 0;
let writtenTotal = 0;
let stopped = false;

for (const f of files.slice(0, maxFiles)) {
  const left = IMPORT_DAILY_ROWS - used;
  if (left < f.messages * perMessage) {
    stopped = true;
    break;
  }
  // Перегляд повідомлень по черзі (нагороди, рекорди року) після імпорту починається спочатку.
  const written = writtenOf(
    d1(f.parts.map(chunkSql).join("\n") + `\nDELETE FROM stats_cache WHERE chat_id = ${groupId};\nDELETE FROM scan_state WHERE chat_id = ${groupId};\n`),
  );
  const day = new Date().toISOString().slice(0, 10);
  d1(`INSERT INTO import_usage (day, rows) VALUES ('${day}', ${written}) ON CONFLICT (day) DO UPDATE SET rows = rows + excluded.rows;`);
  used += written;
  writtenTotal += written;
  done += f.messages;
  perMessage = Math.max(1, writtenTotal / done) * 1.2;
  console.log(`  ${done} / ${pending.reduce((s, c) => s + c.messages.length, 0)} повідомлень · записано рядків: ${writtenTotal}`);
}

const after = Number(rowsOf(d1(countSql, true))[0]?.n) || 0;
console.log(`\nДодано повідомлень: ${after - before}. Записано рядків у базу: ${writtenTotal}.`);
if (stopped) {
  console.log(`Добовий ліміт імпорту вичерпано. Запустіть цю саму команду завтра (після 00:00 UTC), щоб продовжити.`);
  process.exit(2);
}
console.log("Імпорт завершено.");
