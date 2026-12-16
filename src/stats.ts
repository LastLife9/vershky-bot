// Статистика для Mini App: збирається з підсумків по днях (таблиці day_messages і day_reactions).
import { reactionLabel } from "./format";

/** День за київським часом без літнього переходу — так само рахує міграція 0003. */
export function dayOf(unixSeconds: number): number {
  return Math.floor((unixSeconds + 7200) / 86400);
}

export interface DayMessageRow {
  day: number;
  author_id: number;
  cnt: number;
}

export interface DayReactionRow extends DayMessageRow {
  reaction: string;
}

type PeriodName = "week" | "month" | "all";

interface Totals {
  msgs: number;
  reacts: number;
  reactions: Map<string, number>;
  series: [number[], number[]];
}

/** Рядок рейтингу: [id, ім'я, реакції, повідомлення]. */
type RatingRow = [number, string, number, number];

export interface GroupPeriod {
  msgs: number;
  reacts: number;
  members: number;
  /** Зміна порівняно з попереднім періодом: [% повідомлень, % реакцій, різниця учасників]. */
  delta: [number | null, number | null, number] | null;
  series: [number[], number[]];
  rating: RatingRow[];
  reactions: Array<[string, number]>;
  weekdays: number[];
}

export interface MePeriod {
  msgs: number;
  reacts: number;
  avg: number;
  delta: [number | null, number | null, number | null] | null;
  series: [number[], number[]];
  reactions: Array<[string, number]>;
  rank: number;
  of: number;
}

export interface Wrap {
  year: number;
  msgs: number;
  month: [string, number] | null;
  reaction: [string, number] | null;
  rank: number;
  of: number;
}

/** Уся статистика групи; кешується в базі, а кожен глядач отримує з неї свою частину. */
export interface Model {
  today: number;
  since: number | null;
  names: Record<string, string>;
  periods: Record<PeriodName, { labels: string[]; group: GroupPeriod; authors: Record<string, MePeriod> }>;
  wraps: Record<string, Wrap>;
}

const WEEKDAYS = ["Нд", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
const MONTHS_SHORT = ["січ", "лют", "бер", "кві", "тра", "чер", "лип", "сер", "вер", "жов", "лис", "гру"];
const MONTHS = [
  "Січень", "Лютий", "Березень", "Квітень", "Травень", "Червень",
  "Липень", "Серпень", "Вересень", "Жовтень", "Листопад", "Грудень",
];
const TOP_REACTIONS = 5;
const MAX_RATING = 50;

const dateOf = (day: number) => new Date(day * 86400000);
const monthIndex = (day: number) => {
  const d = dateOf(day);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
};
/** Понеділок = 0 … неділя = 6. День 0 (1 січня 1970) — четвер. */
const weekdayMon = (day: number) => (day + 3) % 7;

interface Layout {
  from: number;
  to: number;
  labels: string[];
  bucket: (day: number) => number;
  prev: { from: number; to: number } | null;
}

function layout(period: PeriodName, today: number, firstDay: number): Layout {
  if (period === "week") {
    const from = today - 6;
    const labels = Array.from({ length: 7 }, (_, i) => WEEKDAYS[(from + i + 4) % 7]);
    return { from, to: today, labels, bucket: (d) => d - from, prev: { from: from - 7, to: from - 1 } };
  }
  if (period === "month") {
    const from = today - 27;
    const labels = Array.from({ length: 4 }, (_, i) => {
      const d = dateOf(from + i * 7);
      return `${d.getUTCDate()} ${MONTHS_SHORT[d.getUTCMonth()]}`;
    });
    return { from, to: today, labels, bucket: (d) => Math.floor((d - from) / 7), prev: { from: from - 28, to: from - 1 } };
  }
  const from = Math.min(firstDay, today);
  const first = monthIndex(from);
  const count = monthIndex(today) - first + 1;
  const multiYear = Math.floor(first / 12) !== Math.floor(monthIndex(today) / 12);
  const labels = Array.from({ length: count }, (_, i) => {
    const m = first + i;
    return multiYear ? `${MONTHS_SHORT[m % 12]} ${String(Math.floor(m / 12) % 100).padStart(2, "0")}` : MONTHS_SHORT[m % 12];
  });
  return { from, to: today, labels, bucket: (d) => monthIndex(d) - first, prev: null };
}

function emptyTotals(n: number): Totals {
  return { msgs: 0, reacts: 0, reactions: new Map(), series: [new Array(n).fill(0), new Array(n).fill(0)] };
}

function aggregate(
  msgs: DayMessageRow[],
  reacts: DayReactionRow[],
  from: number,
  to: number,
  buckets: number,
  bucket: (day: number) => number,
) {
  const group = emptyTotals(buckets);
  const byAuthor = new Map<number, Totals>();
  const weekdays = new Array(7).fill(0);
  const author = (id: number) => {
    let t = byAuthor.get(id);
    if (!t) byAuthor.set(id, (t = emptyTotals(buckets)));
    return t;
  };
  for (const r of msgs) {
    if (r.day < from || r.day > to || r.cnt <= 0) continue;
    const b = bucket(r.day);
    for (const t of [group, author(r.author_id)]) {
      t.msgs += r.cnt;
      t.series[0][b] += r.cnt;
    }
    weekdays[weekdayMon(r.day)] += r.cnt;
  }
  for (const r of reacts) {
    if (r.day < from || r.day > to || r.cnt <= 0) continue;
    const b = bucket(r.day);
    const label = reactionLabel(r.reaction);
    for (const t of [group, author(r.author_id)]) {
      t.reacts += r.cnt;
      t.series[1][b] += r.cnt;
      t.reactions.set(label, (t.reactions.get(label) ?? 0) + r.cnt);
    }
  }
  return { group, byAuthor, weekdays };
}

const top = (m: Map<string, number>, n = TOP_REACTIONS) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);

/** Зміна у відсотках; null, якщо порівнювати нема з чим. */
function pct(cur: number, prev: number): number | null {
  if (prev <= 0) return null;
  return Math.round(((cur - prev) / prev) * 100);
}

function rating(byAuthor: Map<number, Totals>, names: Record<string, string>): RatingRow[] {
  return [...byAuthor.entries()]
    .filter(([, t]) => t.msgs > 0 || t.reacts > 0)
    .map(([id, t]): RatingRow => [id, names[id] ?? String(id), t.reacts, t.msgs])
    .sort((a, b) => b[2] - a[2] || b[3] - a[3] || a[1].localeCompare(b[1]));
}

const avg = (t: { msgs: number; reacts: number }) => (t.msgs > 0 ? Math.round((t.reacts / t.msgs) * 10) / 10 : 0);

export function buildModel(
  msgs: DayMessageRow[],
  reacts: DayReactionRow[],
  names: Record<string, string>,
  today: number,
): Model {
  const since = msgs.reduce<number | null>((m, r) => (r.cnt > 0 && (m === null || r.day < m) ? r.day : m), null);
  const periods = {} as Model["periods"];

  for (const name of ["week", "month", "all"] as PeriodName[]) {
    const l = layout(name, today, since ?? today);
    const cur = aggregate(msgs, reacts, l.from, l.to, l.labels.length, l.bucket);
    const prev = l.prev ? aggregate(msgs, reacts, l.prev.from, l.prev.to, 1, () => 0) : null;
    const board = rating(cur.byAuthor, names);
    const members = [...cur.byAuthor.values()].filter((t) => t.msgs > 0).length;
    const prevMembers = prev ? [...prev.byAuthor.values()].filter((t) => t.msgs > 0).length : 0;

    const group: GroupPeriod = {
      msgs: cur.group.msgs,
      reacts: cur.group.reacts,
      members,
      delta: prev
        ? [pct(cur.group.msgs, prev.group.msgs), pct(cur.group.reacts, prev.group.reacts), members - prevMembers]
        : null,
      series: cur.group.series,
      rating: board.slice(0, MAX_RATING),
      reactions: top(cur.group.reactions),
      weekdays: cur.weekdays,
    };

    const authors: Record<string, MePeriod> = {};
    board.forEach(([id], i) => {
      const t = cur.byAuthor.get(id)!;
      const p = prev?.byAuthor.get(id);
      const pAvg = p ? avg(p) : 0;
      authors[id] = {
        msgs: t.msgs,
        reacts: t.reacts,
        avg: avg(t),
        delta: prev
          ? [pct(t.msgs, p?.msgs ?? 0), pct(t.reacts, p?.reacts ?? 0), pAvg > 0 ? pct(avg(t), pAvg) : null]
          : null,
        series: t.series,
        reactions: top(t.reactions),
        rank: i + 1,
        of: board.length,
      };
    });
    periods[name] = { labels: l.labels, group, authors };
  }

  // «Ваш рік у Вершках» — за поточний календарний рік.
  const year = dateOf(today).getUTCFullYear();
  const yearFrom = Math.floor(Date.UTC(year, 0, 1) / 86400000);
  const y = aggregate(msgs, reacts, yearFrom, today, 12, (d) => dateOf(d).getUTCMonth());
  const yearBoard = rating(y.byAuthor, names);
  const wraps: Record<string, Wrap> = {};
  yearBoard.forEach(([id], i) => {
    const t = y.byAuthor.get(id)!;
    if (t.msgs === 0) return;
    const best = t.series[0].reduce((bi, v, m, a) => (v > a[bi] ? m : bi), 0);
    const [reaction] = top(t.reactions, 1);
    wraps[id] = {
      year,
      msgs: t.msgs,
      month: [MONTHS[best], t.series[0][best]],
      reaction: reaction ?? null,
      rank: i + 1,
      of: yearBoard.length,
    };
  });

  return { today, since, names, periods, wraps };
}

/** Частина статистики для одного глядача. */
export function viewFor(model: Model, userId: number) {
  const id = String(userId);
  const periods: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(model.periods)) {
    periods[name] = { labels: p.labels, group: p.group, me: p.authors[id] ?? null };
  }
  return { today: model.today, since: model.since, periods, wrap: model.wraps[id] ?? null };
}
