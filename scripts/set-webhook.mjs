// Підключає бота до розгорнутого Worker'а: вебхук, потрібні типи оновлень і меню команд.
//
// Запуск:
//   npm run set-webhook -- https://tg-stats-bot.<ваш-піддомен>.workers.dev
//   npm run set-webhook -- <адреса> --commands   — показати меню /stats, /me, /help
//                                                 (лише коли SILENT = "false")
//
// Без --commands меню команд прибирається: у тихому режимі бот на команди не відповідає.
//
// Токен: скопіюйте його в @BotFather і просто натисніть Enter — скрипт візьме його з буфера обміну.
// Токен не виводиться на екран і ніде не зберігається. Можна також задати змінну BOT_TOKEN.
// Секрет вебхука береться зі змінної WEBHOOK_SECRET або з файлу .webhook-secret у корені проєкту.

import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import readline from "node:readline";

const TOKEN_RE = /^\d{5,}:[\w-]{30,}$/;
const TOKEN_ANYWHERE_RE = /\d{5,}:[\w-]{30,}/;

function fail(message) {
  console.error(message);
  process.exit(1);
}

const args = process.argv.slice(2);
const withCommands = args.includes("--commands");
const positional = args.filter((a) => !a.startsWith("--"));

if (args.some((a) => TOKEN_ANYWHERE_RE.test(a))) {
  fail(
    "Не вписуйте токен у команду: так його видно на екрані і він зберігається в історії PowerShell.\n" +
      "Запустіть команду лише з адресою, а токен скрипт візьме з буфера обміну.",
  );
}
if (positional.length !== 1) {
  fail("Вкажіть адресу Worker'а: npm run set-webhook -- https://tg-stats-bot.example.workers.dev");
}

let webhookUrl;
try {
  const base = new URL(positional[0]);
  if (base.protocol !== "https:") throw new Error("not https");
  webhookUrl = new URL("/webhook", base).toString();
} catch {
  fail(`Це не схоже на адресу Worker'а: ${positional[0]}\nПотрібно щось на зразок https://tg-stats-bot.example.workers.dev`);
}

async function readSecret() {
  if (process.env.WEBHOOK_SECRET) return process.env.WEBHOOK_SECRET.trim();
  try {
    return (await readFile(new URL("../.webhook-secret", import.meta.url), "utf8")).trim();
  } catch {
    return "";
  }
}

/** Прибирає керівні символи: у деяких терміналах Ctrl+V приходить як символ, а не як вставка. */
function clean(text) {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim();
}

function readClipboard() {
  try {
    if (process.platform === "win32") {
      return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-Clipboard -Raw"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    }
    if (process.platform === "darwin") return execFileSync("pbpaste", { encoding: "utf8" });
  } catch {}
  return "";
}

/** Чекає Enter. Набране чи вставлене не показується на екрані. */
function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    rl._writeToOutput = (text) => {
      if (!muted) rl.output.write(text);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
    muted = true;
  });
}

async function readToken() {
  if (process.env.BOT_TOKEN) return { token: clean(process.env.BOT_TOKEN), source: "змінної BOT_TOKEN" };

  const typed = clean(
    await askHidden(
      "Скопіюйте токен бота в @BotFather (виділіть і Ctrl+C), потім натисніть тут Enter.\n" +
        "Токен на екрані не з'явиться. ",
    ),
  );
  if (typed) return { token: typed, source: "введення" };

  const fromClipboard = clean(readClipboard());
  const match = fromClipboard.match(TOKEN_ANYWHERE_RE);
  return { token: match ? match[0] : fromClipboard, source: "буфера обміну" };
}

async function call(token, method, params = {}) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(`${method}: ${data.error_code} ${data.description}`);
  return data.result;
}

const secret = await readSecret();
if (!secret) fail("Немає секрету вебхука: задайте WEBHOOK_SECRET або створіть файл .webhook-secret.");

const { token, source } = await readToken();
if (!TOKEN_RE.test(token)) {
  fail(
    `Отримано не токен бота (${token.length} символів, з ${source}).\n` +
      "Токен має вигляд 123456789:AAE... — скопіюйте його з повідомлення @BotFather і запустіть скрипт ще раз.",
  );
}

try {
  // Спершу перевіряємо, що токен дійсний, і показуємо, якому боту він належить.
  const me = await call(token, "getMe");
  console.log(`Токен з ${source} прийнято: бот @${me.username}`);

  await call(token, "setWebhook", {
    url: webhookUrl,
    secret_token: secret,
    // Групи: message + message_reaction. Канали: channel_post + message_reaction_count.
    // Реакції Telegram не надсилає, поки їх не попросити явно.
    allowed_updates: ["message", "message_reaction", "channel_post", "message_reaction_count"],
    // Одне з'єднання: оновлення обробляються по черзі, і реакції не переплутаються.
    max_connections: 1,
  });

  if (withCommands) {
    await call(token, "setMyCommands", {
      commands: [
        { command: "stats", description: "Статистика всіх учасників" },
        { command: "me", description: "Моя статистика" },
        { command: "help", description: "Що вміє бот" },
      ],
    });
  } else {
    await call(token, "deleteMyCommands");
  }

  const info = await call(token, "getWebhookInfo");

  console.log(`Вебхук: ${info.url}`);
  console.log(`Типи оновлень: ${(info.allowed_updates ?? []).join(", ")}`);
  console.log(`Оновлень у черзі: ${info.pending_update_count}`);
  console.log(withCommands ? "Меню команд: /stats, /me, /help" : "Меню команд прибрано (тихий режим)");
  if (info.last_error_message) console.log(`Остання помилка доставки: ${info.last_error_message}`);
  console.log(`\nУ wrangler.jsonc має бути "BOT_USERNAME": "${me.username}" (після зміни — npm run deploy).`);
} catch (err) {
  const hint = /401/.test(err.message) ? "\nТокен недійсний: можливо, його відкликали (/revoke). Скопіюйте актуальний." : "";
  fail(`Не вдалося: ${err.message}${hint}`);
}
