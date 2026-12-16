// Вигадані дані для демо (demo/public/demo.json): та сама модель, що й у справжньому /api/stats.
// Учасники, повідомлення, реакції й нагороди згенеровані випадково (з фіксованим зерном), справжніх людей і повідомлень тут немає.
// Запуск: node scripts/demo-data.mjs, потім npm run demo:build.
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Node виконує TypeScript напряму, але шляхи імпорту мають бути з розширенням: копіюємо модулі з виправленими шляхами.
const tmp = mkdtempSync(join(tmpdir(), "vershky-demo-"));
for (const f of ["stats.ts", "format.ts", "scan.ts"]) {
  const src = readFileSync(join(root, "src", f), "utf8").replace(/from "\.\/(\w+)"/g, 'from "./$1.ts"');
  writeFileSync(join(tmp, f), src);
}
const S = await import(pathToFileURL(join(tmp, "stats.ts")).href);
rmSync(tmp, { recursive: true, force: true });

let seed = 20261217;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const pick = (a) => a[Math.floor(rnd() * a.length)];
/** Пуассонове число з середнім m. */
const pois = (m) => {
  if (m <= 0) return 0;
  if (m > 30) return Math.max(0, Math.round(m + Math.sqrt(m) * (rnd() + rnd() + rnd() - 1.5) * 2));
  let k = 0, p = 1;
  const L = Math.exp(-m);
  do { k++; p *= rnd(); } while (p > L);
  return k - 1;
};

const NAMES = ["Остап", "Соломія", "Тарас", "Мирослава", "Богдан", "Ярина", "Назар", "Олеся", "Данило", "Зоряна", "Матвій", "Христина",
  "Устим", "Віра", "Остромир", "Леся", "Северин", "Дзвенислава", "Орест", "Злата", "Ярема", "Мар'яна", "Святослав", "Веселка"];
const names = Object.fromEntries(NAMES.map((n, i) => [i + 1, n]));
// Активність кожного: повідомлень на день і наскільки їм ставлять реакції.
const act = NAMES.map((_, i) => ({ id: i + 1, msgs: [9, 6, 5.5, 4, 3.6, 3, 2.6, 2.2, 1.8, 1.5, 1.2, 1, .9, .7, .6, .5, .4, .35, .3, .25, .2, .15, .1, .05][i], like: .4 + rnd() * .9, give: .3 + rnd() * 1.4 }));
const REACTIONS = [["❤", 1], ["😂", .8], ["🔥", .55], ["👍", .5], ["🤣", .3], ["😁", .25], ["🍓", .15], ["😢", .1], ["🤡", .08], ["🥴", .06]];
const pickReaction = () => { let r = rnd() * REACTIONS.reduce((s, x) => s + x[1], 0); for (const [e, w] of REACTIONS) if ((r -= w) <= 0) return e; return "❤"; };
const TOPICS = [[1, "General", null], [11, "Ігрульки", 0x6fb9f0], [12, "Кіно й серіали", 0xcb86db], [13, "Мемасики", 0xffd67e], [14, "Подорожі", 0x8eee98], [15, "Що поїсти", 0xff93b2]];
const topicW = [3, 2.2, 1.2, 1.6, .6, .8];

const now = Math.floor(Date.now() / 1000);
const today = S.dayOf(now);
const from = today - 420;
const msgs = [], reacts = [], given = [], topicRows = [];
const givenMap = new Map();
for (let day = from; day <= today; day++) {
  const wd = new Date(day * 86400000).getUTCDay();
  const k = (wd === 0 || wd === 6 ? 1.25 : 1) * (0.75 + 0.5 * Math.sin(day / 23) ** 2);
  for (const a of act) {
    // Остап (глядач демо) двічі брав паузу, а Веселка з'явилася недавно.
    if (a.id === 1 && day > today - 200 && day < today - 190) continue;
    if (a.id === 24 && day < today - 60) continue;
    const n = pois(a.msgs * k);
    if (!n) continue;
    msgs.push({ day, author_id: a.id, cnt: n });
    const tp = new Map();
    for (let j = 0; j < n; j++) { let r = rnd() * 9.4, t = 0; while ((r -= topicW[t]) > 0 && t < 5) t++; tp.set(TOPICS[t][0], (tp.get(TOPICS[t][0]) ?? 0) + 1); }
    for (const [topic_id, cnt] of tp) topicRows.push({ day, author_id: a.id, topic_id, cnt });
    const got = new Map();
    for (let j = pois(n * a.like); j > 0; j--) {
      const e = pickReaction();
      got.set(e, (got.get(e) ?? 0) + 1);
      // Хто поставив: частіше ті, хто щедріший на реакції.
      let r = rnd() * act.reduce((s, x) => s + x.give * (x.id === a.id ? 0 : 1), 0), g = act[0];
      for (const x of act) { if (x.id === a.id) continue; if ((r -= x.give) <= 0) { g = x; break; } }
      const key = `${day}|${g.id}|${e}`;
      givenMap.set(key, (givenMap.get(key) ?? 0) + 1);
    }
    for (const [reaction, cnt] of got) reacts.push({ day, author_id: a.id, reaction, cnt });
  }
}
for (const [key, cnt] of givenMap) { const [day, reactor_id, reaction] = key.split("|"); given.push({ day: +day, reactor_id: +reactor_id, reaction, cnt }); }

const year = new Date(today * 86400000).getUTCFullYear();
const hours = [3, 2, 1, 1, 0, 0, 1, 4, 9, 14, 18, 21, 26, 24, 22, 23, 25, 27, 31, 36, 41, 38, 27, 12].map((v) => v * 40 + Math.round(rnd() * 30));
const years = { [year]: { hours, mono: [3, 41, now - 86400 * 75], night: { 7: 112, 3: 64, 13: 31 }, necro: { 5: 6, 2: 4, 9: 3 } } };
const day0 = Math.floor(Date.UTC(year, 0, 1) / 86400000);
const posts = Array.from({ length: 8 }, (_, i) => {
  const author = pick([2, 3, 1, 4, 5, 6, 8]), n = 34 - i * 3 - Math.floor(rnd() * 2);
  const a = Math.round(n * .55), b = Math.round(n * .3);
  return { id: 41000 + i * 977, author, date: (day0 + Math.floor(rnd() * (today - day0))) * 86400 + 50000, topic: pick([1, 11, 13, 13, 12]), n, reactions: [["😂", a], ["❤", b], ["🔥", n - a - b]] };
});

const model = S.buildModel({
  msgs, reacts, given, names, today, topicRows, years, posts,
  topicInfo: TOPICS.slice(1).map(([topic_id, name, icon_color]) => ({ topic_id, name, icon_color })),
});
const d = (daysAgo, h = 14) => (today - daysAgo) * 86400 - 7200 + h * 3600;
const earned = [
  [2, "left", d(300)], [7, "left", d(120)], [7, "prodigal", d(110)], [2, "prodigal", d(290)],
  [3, "fire", d(240)], [1, "fire", d(40)], [5, "fire", d(15)],
  [11, "silent", d(200)], [14, "silent", d(90)], [1, "silent", d(195)],
  [7, "night", d(260, 4)], [3, "night", d(30, 3)],
  [3, "mono", d(75)], [1, "mono", d(180)], [9, "void", d(140)], [16, "void", d(60)],
  [4, "self", d(330)], [1, "self", d(20)], [12, "self", d(8)],
  [19, "ghost", d(170)], [5, "necro", d(220)], [2, "necro", d(45)],
];
model.awards = S.awardHolders(earned, names);
if (model.groupWrap) model.groupWrap.awards = S.yearAwards(model.awards, year);

const view = S.viewFor(model, 1);
const out = { groupId: -1001000000001, chat: { title: "Вершки суспільства, 13%" }, user: { id: 1, name: names[1], admin: false }, ...view };
writeFileSync(join(root, "demo", "public", "demo.json"), JSON.stringify(out));
console.log(`demo/public/demo.json: ${msgs.length} днів×учасників, рік ${year}, ${JSON.stringify(out).length} байтів`);
