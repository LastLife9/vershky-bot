// Генерує спрайтові анімації Mini App у public/app/sprites/*.webp.
// Малює scripts/sprites/generate.html у безголовому Chromium-браузері (Edge або Chrome) і зберігає результат.
//
//   npm run sprites                 усі спрайти
//   npm run sprites -- dollop pipe  лише названі
//
// Браузер шукається в стандартних місцях; інший шлях можна задати змінною BROWSER.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ALL = ["dollop", "dollop-cherry", "hero", "cup", "pipe", "drop", "drop-shadow", "berry", "sprinkles", "sparkle"];
const names = process.argv.slice(2).length ? process.argv.slice(2) : ALL;
const unknown = names.filter((n) => !ALL.includes(n));
if (unknown.length) {
  console.error(`Невідомі спрайти: ${unknown.join(", ")}. Є: ${ALL.join(", ")}`);
  process.exit(1);
}

const candidates = [
  process.env.BROWSER,
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);
const browser = candidates.find((p) => existsSync(p));
if (!browser) {
  console.error("Не знайдено Chrome чи Edge. Вкажіть шлях у змінній BROWSER.");
  process.exit(1);
}

const outDir = join(root, "public", "app", "sprites");
mkdirSync(outDir, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), "sprites-"));
const page = pathToFileURL(join(root, "scripts", "sprites", "generate.html")).href;

try {
  for (const name of names) {
    const started = Date.now();
    const run = spawnSync(
      browser,
      ["--headless=new", "--disable-gpu", "--no-first-run", `--user-data-dir=${profile}`, "--virtual-time-budget=1000", "--dump-dom", `${page}?only=${name}`],
      { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 15 * 60 * 1000 },
    );
    const data = /<textarea id="out">data:image\/webp;base64,([A-Za-z0-9+/=]+)<\/textarea>/.exec(run.stdout ?? "");
    if (!data) {
      console.error(`${name}: браузер не повернув картинку.\n${(run.stderr || run.stdout || String(run.error)).slice(-1500)}`);
      process.exit(1);
    }
    const bytes = Buffer.from(data[1], "base64");
    writeFileSync(join(outDir, `${name}.webp`), bytes);
    console.log(`${name}.webp  ${(bytes.length / 1024).toFixed(1)} КБ  ${((Date.now() - started) / 1000).toFixed(1)} с`);
  }
} finally {
  rmSync(profile, { recursive: true, force: true });
}
