// Показує зібрану статистику в консолі. У тихому режимі бот нічого не пише в Telegram,
// тож дивитися статистику — тут.
//
//   npm run stats                — з бази в Cloudflare
//   npm run stats -- --json      — сирі дані у JSON
//   npm run stats -- --local     — з локальної бази (для npm run dev)
//   npm run stats -- --local --persist-to <папка>

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const wranglerBin = path.join(root, "node_modules", "wrangler", "bin", "wrangler.js");

const SQL = [
  `SELECT id, title, type, first_seen FROM chats`,
  `SELECT mc.chat_id, mc.author_id, mc.cnt, s.name
     FROM message_counts mc LEFT JOIN senders s ON s.id = mc.author_id WHERE mc.cnt > 0`,
  `SELECT rc.chat_id, rc.author_id, rc.reaction, rc.cnt, s.name
     FROM reaction_counts rc LEFT JOIN senders s ON s.id = rc.author_id WHERE rc.cnt > 0`,
].join(";\n");

function reactionLabel(key) {
  if (key === "paid") return "⭐";
  if (key.startsWith("custom:")) return "🧩";
  return key;
}

/** Читає готові лічильники з D1 через wrangler. Повертає чати з авторами, від найактивніших. */
export function loadStats({ local = false, persistTo } = {}) {
  const args = [wranglerBin, "d1", "execute", "tg-stats", local ? "--local" : "--remote", "--json", "--command", SQL];
  if (persistTo) args.push("--persist-to", persistTo);
  const out = execFileSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, WRANGLER_HIDE_BANNER: "true", FORCE_COLOR: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const [chatRows, messageRows, reactionRows] = JSON.parse(out).map((r) => r.results);

  const chats = new Map();
  const chat = (id) => {
    if (!chats.has(id)) chats.set(id, { id, title: String(id), type: "?", since: null, authors: new Map() });
    return chats.get(id);
  };
  const author = (c, id, name) => {
    if (!c.authors.has(id)) c.authors.set(id, { id, name: name ?? String(id), messages: 0, reactions: {} });
    return c.authors.get(id);
  };

  for (const r of chatRows) Object.assign(chat(r.id), { title: r.title ?? String(r.id), type: r.type, since: r.first_seen });
  for (const r of messageRows) author(chat(r.chat_id), r.author_id, r.name).messages = r.cnt;
  for (const r of reactionRows) {
    const a = author(chat(r.chat_id), r.author_id, r.name);
    const label = reactionLabel(r.reaction);
    a.reactions[label] = (a.reactions[label] ?? 0) + r.cnt;
  }

  return [...chats.values()]
    .map((c) => {
      const authors = [...c.authors.values()].map((a) => ({
        ...a,
        reactionsTotal: Object.values(a.reactions).reduce((s, n) => s + n, 0),
      }));
      authors.sort(
        (a, b) => b.messages - a.messages || b.reactionsTotal - a.reactionsTotal || a.name.localeCompare(b.name),
      );
      return { ...c, authors };
    })
    .filter((c) => c.authors.length > 0);
}

function plural(n, one, few, many) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

function formatDate(unix) {
  return new Intl.DateTimeFormat("uk-UA", {
    timeZone: "Europe/Kyiv",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(new Date(unix * 1000));
}

export function formatStats(chats) {
  if (chats.length === 0) return "Поки що немає даних.";
  const lines = [];
  for (const c of chats) {
    const isChannel = c.type === "channel";
    const kind = isChannel ? "канал" : "група";
    lines.push(`${isChannel ? "📢" : "👥"} ${c.title} (${kind}, id ${c.id})${c.since ? ` · рахую з ${formatDate(c.since)}` : ""}`);
    c.authors.forEach((a, i) => {
      const posts = isChannel
        ? `${a.messages} ${plural(a.messages, "допис", "дописи", "дописів")}`
        : `${a.messages} ${plural(a.messages, "повідомлення", "повідомлення", "повідомлень")}`;
      const total = `${a.reactionsTotal} ${plural(a.reactionsTotal, "реакція", "реакції", "реакцій")}`;
      const breakdown = Object.entries(a.reactions)
        .sort((x, y) => y[1] - x[1])
        .map(([label, n]) => `${label} ${n}`)
        .join(" · ");
      lines.push(`  ${i + 1}. ${a.name} — ${posts} · ${total}${breakdown ? `: ${breakdown}` : ""}`);
    });
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const persistIndex = argv.indexOf("--persist-to");
  try {
    const chats = loadStats({
      local: argv.includes("--local"),
      persistTo: persistIndex >= 0 ? argv[persistIndex + 1] : undefined,
    });
    console.log(argv.includes("--json") ? JSON.stringify(chats, null, 2) : formatStats(chats));
  } catch (err) {
    console.error("Не вдалося прочитати базу:", err.stderr?.toString() || err.message);
    process.exit(1);
  }
}
