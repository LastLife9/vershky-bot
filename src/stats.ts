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

export interface DayTopicRow extends DayMessageRow {
  topic_id: number;
}

export interface TopicRow {
  topic_id: number;
  name: string;
  icon_color: number | null;
}

/** Тема в статистиці групи: [id, назва, повідомлення, учасники, колір значка або null]. */
type GroupTopic = [number, string, number, number, number | null];
/** Тема в статистиці учасника: [id, назва, повідомлення, колір значка або null]. */
type MyTopic = [number, string, number, number | null];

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
  /** Теми форуму, де написали найбільше; порожньо, якщо в групі немає тем. */
  topics: GroupTopic[];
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
  topics: MyTopic[];
}

export interface Wrap {
  year: number;
  msgs: number;
  month: [string, number] | null;
  reaction: [string, number] | null;
  rank: number;
  of: number;
}

/** Рік групи: бачить кожен учасник, навіть якщо сам ще нічого не писав. */
export interface GroupWrap {
  year: number;
  msgs: number;
  month: [string, number] | null;
  reaction: [string, number] | null;
  members: number;
  /** Хто отримав найбільше реакцій за рік: ім'я і кількість. */
  top: [string, number] | null;
}

/** Уся статистика групи; кешується в базі, а кожен глядач отримує з неї свою частину. */
export interface Model {
  today: number;
  since: number | null;
  names: Record<string, string>;
  periods: Record<PeriodName, { labels: string[]; group: GroupPeriod; authors: Record<string, MePeriod> }>;
  wraps: Record<string, Wrap>;
  groupWrap?: GroupWrap | null;
  /** Нагороди: хто їх має — [id, ім'я, unix-дата отримання], від найпершого. */
  awards?: Record<AwardId, AwardHolder[]>;
  /** У групі є теми форуму (бот бачив хоч одну). */
  forum: boolean;
}

const WEEKDAYS = ["Нд", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
const MONTHS_SHORT = ["січ", "лют", "бер", "кві", "тра", "чер", "лип", "сер", "вер", "жов", "лис", "гру"];
const MONTHS = [
  "Січень", "Лютий", "Березень", "Квітень", "Травень", "Червень",
  "Липень", "Серпень", "Вересень", "Жовтень", "Листопад", "Грудень",
];
const TOP_REACTIONS = 5;
const MAX_RATING = 50;
const MAX_TOPICS = 12;
const MAX_MY_TOPICS = 5;
const GENERAL_TOPIC = 1;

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

/** Скільки повідомлень у кожній темі за період: для групи (з кількістю учасників) і для кожного учасника. */
function topicTotals(rows: DayTopicRow[], from: number, to: number, info: Map<number, TopicRow>) {
  const group = new Map<number, { msgs: number; members: Set<number> }>();
  const byAuthor = new Map<number, Map<number, number>>();
  for (const r of rows) {
    if (r.day < from || r.day > to || r.cnt <= 0) continue;
    let g = group.get(r.topic_id);
    if (!g) group.set(r.topic_id, (g = { msgs: 0, members: new Set() }));
    g.msgs += r.cnt;
    g.members.add(r.author_id);
    let a = byAuthor.get(r.author_id);
    if (!a) byAuthor.set(r.author_id, (a = new Map()));
    a.set(r.topic_id, (a.get(r.topic_id) ?? 0) + r.cnt);
  }
  const name = (id: number) => info.get(id)?.name ?? (id === GENERAL_TOPIC ? "Загальна" : "Тема без назви");
  const color = (id: number) => info.get(id)?.icon_color ?? null;
  const groupTopics: GroupTopic[] = [...group.entries()]
    .map(([id, g]): GroupTopic => [id, name(id), g.msgs, g.members.size, color(id)])
    .sort((a, b) => b[2] - a[2] || b[3] - a[3] || a[1].localeCompare(b[1]))
    .slice(0, MAX_TOPICS);
  const mine = (authorId: number): MyTopic[] =>
    [...(byAuthor.get(authorId) ?? new Map<number, number>()).entries()]
      .map(([id, n]): MyTopic => [id, name(id), n, color(id)])
      .sort((a, b) => b[2] - a[2] || a[1].localeCompare(b[1]))
      .slice(0, MAX_MY_TOPICS);
  return { groupTopics, mine };
}

export function buildModel(
  msgs: DayMessageRow[],
  reacts: DayReactionRow[],
  names: Record<string, string>,
  today: number,
  topicRows: DayTopicRow[] = [],
  topicInfo: TopicRow[] = [],
): Model {
  const info = new Map(topicInfo.map((t) => [t.topic_id, t]));
  const since = msgs.reduce<number | null>((m, r) => (r.cnt > 0 && (m === null || r.day < m) ? r.day : m), null);
  const periods = {} as Model["periods"];

  for (const name of ["week", "month", "all"] as PeriodName[]) {
    const l = layout(name, today, since ?? today);
    const cur = aggregate(msgs, reacts, l.from, l.to, l.labels.length, l.bucket);
    const prev = l.prev ? aggregate(msgs, reacts, l.prev.from, l.prev.to, 1, () => 0) : null;
    const board = rating(cur.byAuthor, names);
    const members = [...cur.byAuthor.values()].filter((t) => t.msgs > 0).length;
    const prevMembers = prev ? [...prev.byAuthor.values()].filter((t) => t.msgs > 0).length : 0;
    const topics = topicTotals(topicRows, l.from, l.to, info);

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
      topics: topics.groupTopics,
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
        topics: topics.mine(id),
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

  const gm = y.group.series[0];
  const gBest = gm.reduce((bi, v, m, a) => (v > a[bi] ? m : bi), 0);
  const [gReaction] = top(y.group.reactions, 1);
  const groupWrap: GroupWrap | null =
    y.group.msgs > 0
      ? {
          year,
          msgs: y.group.msgs,
          month: [MONTHS[gBest], gm[gBest]],
          reaction: gReaction ?? null,
          members: [...y.byAuthor.values()].filter((t) => t.msgs > 0).length,
          top: yearBoard[0] && yearBoard[0][2] > 0 ? [yearBoard[0][1], yearBoard[0][2]] : null,
        }
      : null;

  return { today, since, names, periods, wraps, groupWrap, forum: topicRows.length > 0 || topicInfo.length > 0 };
}

// ---------- Нагороди ----------

export const AWARDS = ["left", "fire", "silent"] as const;
export type AwardId = (typeof AWARDS)[number];
export type AwardHolder = [number, string, number];
/** Нагорода, яку хтось має: [id учасника, нагорода, unix-дата отримання]. */
export type Earned = [number, AwardId, number];

/** «Живий активний» учасник: писав за останні стільки днів і після того не виходив з групи. */
const ACTIVE_DAYS = 30;
/** «Не писати тиждень»: стільки повних днів поспіль без жодного повідомлення. */
const SILENT_DAYS = 7;
/** «Вогники від усіх» дається, лише коли, крім самого учасника, живих активних хоча б стільки. */
const MIN_FIRE_FROM = 2;

export interface LeaveRow {
  user_id: number;
  /** Перший і останній вихід (unix-час). */
  first: number;
  last: number;
  name?: string | null;
}

export interface FireRow {
  author_id: number;
  reactor_id: number;
  first_date: number;
}

/** Початок дня за київським часом без літнього переходу (як dayOf). */
const dayStart = (day: number) => day * 86400 - 7200;

/**
 * Хто зараз відповідає умовам нагород; кожен — з датою, коли вперше їх виконав.
 * Канали й анонімні адміни (id < 0) нагород не отримують і в «активних» не рахуються.
 */
export function currentAwards(msgs: DayMessageRow[], leaves: LeaveRow[], fires: FireRow[], today: number): Earned[] {
  const out: Earned[] = [];
  const lastLeave = new Map(leaves.map((l) => [l.user_id, l.last]));

  // «Лівнути з бесіди»: хоч раз сам вийшов з групи.
  for (const l of leaves) if (l.user_id > 0) out.push([l.user_id, "left", l.first]);

  const days = new Map<number, number[]>();
  for (const r of msgs) {
    if (r.cnt <= 0 || r.author_id <= 0) continue;
    let d = days.get(r.author_id);
    if (!d) days.set(r.author_id, (d = []));
    d.push(r.day);
  }

  // «Не писати тиждень»: 7 днів тиші між двома днями з повідомленнями
  // або від останнього повідомлення до сьогодні (якщо після нього не виходив з групи).
  const alive = new Set<number>();
  for (const [id, d] of days) {
    d.sort((a, b) => a - b);
    const last = d[d.length - 1];
    const left = lastLeave.get(id);
    const stayed = left === undefined || dayOf(left) < last;
    if (stayed && last > today - ACTIVE_DAYS) alive.add(id);
    let earned: number | null = null;
    for (let i = 1; i < d.length && earned === null; i++) {
      if (d[i] - d[i - 1] - 1 >= SILENT_DAYS) earned = d[i - 1] + SILENT_DAYS + 1;
    }
    if (earned === null && stayed && today - last - 1 >= SILENT_DAYS) earned = last + SILENT_DAYS + 1;
    if (earned !== null) out.push([id, "silent", dayStart(earned)]);
  }

  // «Вогники від усіх»: 🔥 хоч раз від кожного іншого живого активного учасника.
  const got = new Map<number, Map<number, number>>();
  for (const f of fires) {
    let m = got.get(f.author_id);
    if (!m) got.set(f.author_id, (m = new Map()));
    m.set(f.reactor_id, f.first_date);
  }
  for (const [id, from] of got) {
    if (id <= 0) continue;
    const need = [...alive].filter((x) => x !== id);
    if (need.length < MIN_FIRE_FROM || !need.every((x) => from.has(x))) continue;
    out.push([id, "fire", Math.max(...need.map((x) => from.get(x)!))]);
  }
  return out;
}

/** Власники кожної нагороди з іменами: від того, хто отримав першим. */
export function awardHolders(earned: Earned[], names: Record<string, string>): Record<AwardId, AwardHolder[]> {
  const out = Object.fromEntries(AWARDS.map((a) => [a, [] as AwardHolder[]])) as Record<AwardId, AwardHolder[]>;
  for (const [id, award, date] of earned) {
    if (out[award]) out[award].push([id, names[id] ?? "Учасник", date]);
  }
  for (const list of Object.values(out)) list.sort((a, b) => a[2] - b[2] || a[1].localeCompare(b[1]));
  return out;
}

/** Частина статистики для одного глядача. */
export function viewFor(model: Model, userId: number) {
  const id = String(userId);
  const periods: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(model.periods)) {
    periods[name] = { labels: p.labels, group: p.group, me: p.authors[id] ?? null };
  }
  return {
    today: model.today,
    since: model.since,
    forum: model.forum ?? false,
    periods,
    wrap: model.wraps[id] ?? null,
    groupWrap: model.groupWrap ?? null,
    awards: model.awards ?? null,
  };
}
