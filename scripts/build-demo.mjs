// Копіює справжню Mini App у демо-Worker (demo/public), щоб показати дизайн на вигаданих даних з demo/public/demo.json.
// Сторінка сама вмикає демо-режим на адресі vershky-miniapp-demo…: бере дані з demo.json, ховає налаштування й «Поділитися».
// Запуск: npm run demo:build, потім у папці demo: npx wrangler deploy
import { copyFileSync, cpSync, existsSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
for (const f of ["index.html", "import.js"]) {
  copyFileSync(join(root, "public", "app", f), join(root, "demo", "public", f));
  console.log(`demo/public/${f}`);
}
// Папку спрайтів замінюємо цілком, щоб у демо не лишалося старих картинок.
rmSync(join(root, "demo", "public", "sprites"), { recursive: true, force: true });
cpSync(join(root, "public", "app", "sprites"), join(root, "demo", "public", "sprites"), { recursive: true });
console.log("demo/public/sprites/");
if (!existsSync(join(root, "demo", "public", "demo.json"))) {
  console.error("Немає demo/public/demo.json: збережіть туди відповідь /api/stats з вигаданими даними.");
  process.exit(1);
}
