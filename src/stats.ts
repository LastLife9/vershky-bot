// Статистика для Mini App: збирається з підсумків по днях (таблиці day_messages, day_reactions, day_given, day_topics).
import { reactionLabel } from "./format";
import type { YearScan } from "./scan";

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

/** Реакції, які учасник поставив за день. */
export interface DayGivenRow {
  day: number;
  reactor_id: number;
  reaction: string;
  cnt: number;
}

export interface DayTopicRow extends DayMessageRow {
  topic_id: number;
}

export interface TopicRow {
  topic_id: number;
  name: string;
  icon_color: number | null;
}

/** Повідомлення з найбільшою кількістю реакцій: id, автор, unix-дата, тема, усього реакцій, [реакція, кількість]. */
export interface TopPost {
  id: number;
  author: number;
  date: number;
  topic: number | null;
  n: number;
  reactions: Array<[string, number]>;
}

/** [id учасника, число]. */
type Pair = [number, number];

/** Тема в статистиці групи: [id, назва, повідомлення, учасники, колір значка або null, хто писав найбільше]. */
type GroupTopic = [number, string, number, number, number | null, Pair[]];
/** Тема в статистиці учасника: [id, назва, повідомлення, колір значка або null]. */
type MyTopic = [number, string, number, number | null];

type PeriodName = "week" | "month" | "all";

interface Totals {
  msgs: number;
  reacts: number;
  given: number;
  reactions: Map<string, number>;
  givenReactions: Map<string, number>;
  /** [повідомлення, отримані реакції, поставлені реакції] по стовпчиках. */
  series: [number[], number[], number[]];
}

/** Рядок рейтингу: [id, ім'я, отримані реакції, повідомлення, поставлені реакції, три найчастіші отримані реакції]. */
type RatingRow = [number, string, number, number, number, Array<[string, number]>];

/** Реакція групи: [реакція, скільки, хто ставив найбільше, хто отримав найбільше]. */
type GroupReaction = [string, number, Pair[], Pair[]];

export interface GroupPeriod {
  msgs: number;
  reacts: number;
  given: number;
  members: number;
  /** Зміна порівняно з попереднім періодом: [% повідомлень, % реакцій, різниця учасників]. */
  delta: [number | null, number | null, number] | null;
  series: [number[], number[]];
  /** Хто найбільше писав і отримав реакцій у кожному стовпчику графіка: [повідомлення, реакції]. */
  tops: [Pair[][], Pair[][]];
  rating: RatingRow[];
  reactions: GroupReaction[];
  weekdays: number[];
  /** Теми форуму, де написали найбільше; порожньо, якщо в групі немає тем. */
  topics: GroupTopic[];
}

export interface MePeriod {
  msgs: number;
  reacts: number;
  given: number;
  avg: number;
  /** [% повідомлень, % отриманих реакцій, % середнього, % поставлених реакцій]. */
  delta: [number | null, number | null, number | null, number | null] | null;
  series: [number[], number[], number[]];
  reactions: Array<[string, number]>;
  givenReactions: Array<[string, number]>;
  rank: number;
  of: number;
  topics: MyTopic[];
}

/** Рік учасника: для картки «А ви» в підсумку року. */
export interface Wrap {
  year: number;
  msgs: number;
  reacts: number;
  given: number;
  month: [string, number] | null;
  reaction: [string, number] | null;
  /** Місце за повідомленнями. */
  rank: number;
  of: number;
}

/** Рік групи: бачить кожен учасник. */
export interface GroupWrap {
  year: number;
  msgs: number;
  reacts: number;
  given: number;
  members: number;
  /** Скільки днів у групі хтось писав. */
  days: number;
  /** Повідомлення по місяцях. */
  months: number[];
  month: [string, number] | null;
  /** Найактивніший день: [день, повідомлень]. */
  day: [number, number] | null;
  /** Повідомлення за годинами доби; null, поки повідомлення не переглянуто. */
  hours: number[] | null;
  reaction: [string, number] | null;
  reactions: Array<[string, number]>;
  topMsgs: Pair[];
  topRecv: Pair[];
  topGiven: Pair[];
  /** Найвище середнє реакцій на повідомлення (серед тих, хто написав хоча б 50). */
  topAvg: Array<[number, number]>;
  topics: MyTopic[];
  posts: TopPost[];
  /** Хто отримав нагороди цього року: [нагорода, [[id, unix-дата]]]. */
  awards: Array<[AwardId, Pair[]]>;
  records: {
    mono: [number, number, number] | null;
    night: Pair | null;
    necro: Pair | null;
  };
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

export interface ModelInput {
  msgs: DayMessageRow[];
  reacts: DayReactionRow[];
  given?: DayGivenRow[];
  names: Record<string, string>;
  today: number;
  topicRows?: DayTopicRow[];
  topicInfo?: TopicRow[];
  /** Рекорди років з перегляду повідомлень. */
  years?: Record<string, YearScan>;
  /** Найпопулярніші повідомлення поточного року. */
  posts?: TopPost[];
}

const WEEKDAYS = ["Нд", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
const MONTHS_SHORT = ["січ", "лют", "бер", "кві", "тра", "чер", "лип", "сер", "вер", "жов", "лис", "гру"];
const MONTHS = [
  "Січень", "Лютий", "Березень", "Квітень", "Травень", "Червень",
  "Липень", "Серпень", "Вересень", "Жовтень", "Листопад", "Грудень",
];
const TOP_REACTIONS = 5;
const GROUP_REACTIONS = 8;
const REACTION_PEOPLE = 8;
const MAX_RATING = 100;
const MAX_TOPICS = 12;
const MAX_MY_TOPICS = 5;
const TOPIC_PEOPLE = 5;
const BUCKET_TOP = 3;
const WRAP_TOP = 5;
const AVG_MIN_MSGS = 50;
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
  return {
    msgs: 0, reacts: 0, given: 0, reactions: new Map(), givenReactions: new Map(),
    series: [new Array(n).fill(0), new Array(n).fill(0), new Array(n).fill(0)],
  };
}

const add = <K>(m: Map<K, number>, k: K, n: number) => m.set(k, (m.get(k) ?? 0) + n);
const nested = <K>(m: Map<string, Map<K, number>>, k: string) => {
  let v = m.get(k);
  if (!v) m.set(k, (v = new Map()));
  return v;
};

function aggregate(
  msgs: DayMessageRow[],
  reacts: DayReactionRow[],
  given: DayGivenRow[],
  from: number,
  to: number,
  buckets: number,
  bucket: (day: number) => number,
) {
  const group = emptyTotals(buckets);
  const byAuthor = new Map<number, Totals>();
  const weekdays = new Array(7).fill(0);
  const days = new Map<number, number>();
  /** Реакція → хто ставив / хто отримав → скільки. */
  const givers = new Map<string, Map<number, number>>();
  const receivers = new Map<string, Map<number, number>>();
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
    add(days, r.day, r.cnt);
  }
  for (const r of reacts) {
    if (r.day < from || r.day > to || r.cnt <= 0) continue;
    const b = bucket(r.day);
    const label = reactionLabel(r.reaction);
    for (const t of [group, author(r.author_id)]) {
      t.reacts += r.cnt;
      t.series[1][b] += r.cnt;
      add(t.reactions, label, r.cnt);
    }
    add(nested(receivers, label), r.author_id, r.cnt);
  }
  for (const r of given) {
    if (r.day < from || r.day > to || r.cnt <= 0) continue;
    const b = bucket(r.day);
    const label = reactionLabel(r.reaction);
    for (const t of [group, author(r.reactor_id)]) {
      t.given += r.cnt;
      t.series[2][b] += r.cnt;
      add(t.givenReactions, label, r.cnt);
    }
    add(nested(givers, label), r.reactor_id, r.cnt);
  }
  return { group, byAuthor, weekdays, days, givers, receivers };
}

const top = <K>(m: Map<K, number>, n = TOP_REACTIONS) =>
  [...m.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, n);

/** Зміна у відсотках; null, якщо порівнювати нема з чим. */
function pct(cur: number, prev: number): number | null {
  if (prev <= 0) return null;
  return Math.round(((cur - prev) / prev) * 100);
}

function rating(byAuthor: Map<number, Totals>, names: Record<string, string>): RatingRow[] {
  return [...byAuthor.entries()]
    .filter(([id, t]) => (t.msgs > 0 || t.reacts > 0 || t.given > 0) && (t.msgs > 0 || t.reacts > 0 || names[id] !== undefined))
    .map(([id, t]): RatingRow => [id, names[id] ?? String(id), t.reacts, t.msgs, t.given, top(t.reactions, 3)])
    .sort((a, b) => b[2] - a[2] || b[3] - a[3] || b[4] - a[4] || a[1].localeCompare(b[1]));
}

const avg = (t: { msgs: number; reacts: number }) => (t.msgs > 0 ? Math.round((t.reacts / t.msgs) * 10) / 10 : 0);

/** Хто найбільше у кожному стовпчику: для показника k (0 — повідомлення, 1 — реакції). */
function bucketTops(byAuthor: Map<number, Totals>, n: number, k: 0 | 1): Pair[][] {
  return Array.from({ length: n }, (_, b) =>
    [...byAuthor.entries()]
      .map(([id, t]): Pair => [id, t.series[k][b]])
      .filter(([, v]) => v > 0)
      .sort((x, y) => y[1] - x[1])
      .slice(0, BUCKET_TOP),
  );
}

const topicName = (info: Map<number, TopicRow>, id: number) =>
  info.get(id)?.name ?? (id === GENERAL_TOPIC ? "Загальна" : "Тема без назви");

/** Скільки повідомлень у кожній темі за період: для групи (з учасниками) і для кожного учасника. */
function topicTotals(rows: DayTopicRow[], from: number, to: number, info: Map<number, TopicRow>) {
  const group = new Map<number, { msgs: number; members: Map<number, number> }>();
  const byAuthor = new Map<number, Map<number, number>>();
  for (const r of rows) {
    if (r.day < from || r.day > to || r.cnt <= 0) continue;
    let g = group.get(r.topic_id);
    if (!g) group.set(r.topic_id, (g = { msgs: 0, members: new Map() }));
    g.msgs += r.cnt;
    add(g.members, r.author_id, r.cnt);
    let a = byAuthor.get(r.author_id);
    if (!a) byAuthor.set(r.author_id, (a = new Map()));
    add(a, r.topic_id, r.cnt);
  }
  const color = (id: number) => info.get(id)?.icon_color ?? null;
  const groupTopics: GroupTopic[] = [...group.entries()]
    .map(([id, g]): GroupTopic => [id, topicName(info, id), g.msgs, g.members.size, color(id), top(g.members, TOPIC_PEOPLE)])
    .sort((a, b) => b[2] - a[2] || b[3] - a[3] || a[1].localeCompare(b[1]))
    .slice(0, MAX_TOPICS);
  const mine = (authorId: number): MyTopic[] =>
    [...(byAuthor.get(authorId) ?? new Map<number, number>()).entries()]
      .map(([id, n]): MyTopic => [id, topicName(info, id), n, color(id)])
      .sort((a, b) => b[2] - a[2] || a[1].localeCompare(b[1]))
      .slice(0, MAX_MY_TOPICS);
  return { groupTopics, mine };
}

const maxOf = (rec: Record<string, number>): Pair | null => {
  let best: Pair | null = null;
  for (const [id, n] of Object.entries(rec)) if (!best || n > best[1]) best = [Number(id), n];
  return best;
};

export function buildModel(input: ModelInput): Model {
  const { msgs, reacts, names, today } = input;
  const given = input.given ?? [];
  const topicRows = input.topicRows ?? [];
  const topicInfo = input.topicInfo ?? [];
  const info = new Map(topicInfo.map((t) => [t.topic_id, t]));
  const since = msgs.reduce<number | null>((m, r) => (r.cnt > 0 && (m === null || r.day < m) ? r.day : m), null);
  const periods = {} as Model["periods"];

  for (const name of ["week", "month", "all"] as PeriodName[]) {
    const l = layout(name, today, since ?? today);
    const n = l.labels.length;
    const cur = aggregate(msgs, reacts, given, l.from, l.to, n, l.bucket);
    const prev = l.prev ? aggregate(msgs, reacts, given, l.prev.from, l.prev.to, 1, () => 0) : null;
    const board = rating(cur.byAuthor, names);
    const members = [...cur.byAuthor.values()].filter((t) => t.msgs > 0).length;
    const prevMembers = prev ? [...prev.byAuthor.values()].filter((t) => t.msgs > 0).length : 0;
    const topics = topicTotals(topicRows, l.from, l.to, info);

    const group: GroupPeriod = {
      msgs: cur.group.msgs,
      reacts: cur.group.reacts,
      given: cur.group.given,
      members,
      delta: prev
        ? [pct(cur.group.msgs, prev.group.msgs), pct(cur.group.reacts, prev.group.reacts), members - prevMembers]
        : null,
      series: [cur.group.series[0], cur.group.series[1]],
      tops: [bucketTops(cur.byAuthor, n, 0), bucketTops(cur.byAuthor, n, 1)],
      rating: board.slice(0, MAX_RATING),
      reactions: top(cur.group.reactions, GROUP_REACTIONS).map(([label, cnt]): GroupReaction => [
        label,
        cnt,
        top(cur.givers.get(label) ?? new Map<number, number>(), REACTION_PEOPLE),
        top(cur.receivers.get(label) ?? new Map<number, number>(), REACTION_PEOPLE),
      ]),
      weekdays: cur.weekdays,
      topics: topics.groupTopics,
    };

    // Місце — за отриманими реакціями серед тих, хто писав або отримував реакції.
    const ranked = board.filter((r) => r[2] > 0 || r[3] > 0);
    const authors: Record<string, MePeriod> = {};
    board.forEach(([id]) => {
      const t = cur.byAuthor.get(id)!;
      const p = prev?.byAuthor.get(id);
      const pAvg = p ? avg(p) : 0;
      const rank = ranked.findIndex((r) => r[0] === id);
      authors[id] = {
        msgs: t.msgs,
        reacts: t.reacts,
        given: t.given,
        avg: avg(t),
        delta: prev
          ? [pct(t.msgs, p?.msgs ?? 0), pct(t.reacts, p?.reacts ?? 0), pAvg > 0 ? pct(avg(t), pAvg) : null, pct(t.given, p?.given ?? 0)]
          : null,
        series: t.series,
        reactions: top(t.reactions),
        givenReactions: top(t.givenReactions),
        rank: rank >= 0 ? rank + 1 : 0,
        of: ranked.length,
        topics: topics.mine(id),
      };
    });
    periods[name] = { labels: l.labels, group, authors };
  }

  // Підсумок поточного календарного року.
  const year = dateOf(today).getUTCFullYear();
  const yearFrom = Math.floor(Date.UTC(year, 0, 1) / 86400000);
  const y = aggregate(msgs, reacts, given, yearFrom, today, 12, (d) => dateOf(d).getUTCMonth());
  const byMsgs = [...y.byAuthor.entries()].filter(([, t]) => t.msgs > 0).sort((a, b) => b[1].msgs - a[1].msgs);
  const wraps: Record<string, Wrap> = {};
  byMsgs.forEach(([id, t], i) => {
    const best = t.series[0].reduce((bi, v, m, a) => (v > a[bi] ? m : bi), 0);
    const [reaction] = top(t.reactions, 1);
    wraps[id] = {
      year,
      msgs: t.msgs,
      reacts: t.reacts,
      given: t.given,
      month: [MONTHS[best], t.series[0][best]],
      reaction: reaction ?? null,
      rank: i + 1,
      of: byMsgs.length,
    };
  });

  const gm = y.group.series[0];
  const gBest = gm.reduce((bi, v, m, a) => (v > a[bi] ? m : bi), 0);
  const people = (k: "msgs" | "reacts" | "given"): Pair[] =>
    [...y.byAuthor.entries()]
      .map(([id, t]): Pair => [id, t[k]])
      .filter(([, v]) => v > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, WRAP_TOP);
  const busiest = [...y.days.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0] ?? null;
  const scanned = input.years?.[String(year)] ?? null;
  const yearTopics = topicTotals(topicRows, yearFrom, today, info).groupTopics.slice(0, WRAP_TOP);
  const groupWrap: GroupWrap | null =
    y.group.msgs > 0
      ? {
          year,
          msgs: y.group.msgs,
          reacts: y.group.reacts,
          given: y.group.given,
          members: byMsgs.length,
          days: y.days.size,
          months: gm,
          month: [MONTHS[gBest], gm[gBest]],
          day: busiest,
          hours: scanned && scanned.hours.some((v) => v > 0) ? scanned.hours : null,
          reaction: top(y.group.reactions, 1)[0] ?? null,
          reactions: top(y.group.reactions),
          topMsgs: people("msgs"),
          topRecv: people("reacts"),
          topGiven: people("given"),
          topAvg: byMsgs
            .filter(([, t]) => t.msgs >= AVG_MIN_MSGS)
            .map(([id, t]): [number, number] => [id, avg(t)])
            .sort((a, b) => b[1] - a[1])
            .slice(0, WRAP_TOP),
          topics: yearTopics.map((t): MyTopic => [t[0], t[1], t[2], t[4]]),
          posts: input.posts ?? [],
          awards: [],
          records: {
            mono: scanned?.mono ?? null,
            night: scanned ? maxOf(scanned.night) : null,
            necro: scanned ? maxOf(scanned.necro) : null,
          },
        }
      : null;

  return { today, since, names, periods, wraps, groupWrap, forum: topicRows.length > 0 || topicInfo.length > 0 };
}

// ---------- Нагороди ----------

export const AWARDS = ["left", "fire", "silent", "night", "mono", "void", "self", "ghost", "prodigal", "necro"] as const;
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
/** «Привид»: стільки реакцій на чужі повідомлення за календарний місяць без жодного свого повідомлення. */
const GHOST_REACTIONS = 20;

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

export interface JoinRow {
  user_id: number;
  date: number;
}

/** Початок дня за київським часом без літнього переходу (як dayOf). */
const dayStart = (day: number) => day * 86400 - 7200;

/**
 * Хто зараз відповідає умовам нагород, які видно з підсумків по днях; кожен — з датою, коли вперше їх виконав.
 * Канали й анонімні адміни (id < 0) нагород не отримують і в «активних» не рахуються.
 * «Нічна зміна», «Монолог», «Голос у порожнечу» і «Некромант» дає перегляд повідомлень (scan.ts),
 * «Сам собі вершок» — тригери бази.
 */
export function currentAwards(
  msgs: DayMessageRow[],
  leaves: LeaveRow[],
  fires: FireRow[],
  today: number,
  given: DayGivenRow[] = [],
  joins: JoinRow[] = [],
): Earned[] {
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

  // «Привид»: календарний місяць (уже завершений) без жодного повідомлення, але 20+ реакцій на чужі.
  const curMonth = monthIndex(today);
  const wrote = new Set<string>();
  for (const r of msgs) if (r.cnt > 0) wrote.add(`${r.author_id}:${monthIndex(r.day)}`);
  const reacted = new Map<string, number>();
  for (const r of given) if (r.cnt > 0 && r.reactor_id > 0) add(reacted, `${r.reactor_id}:${monthIndex(r.day)}`, r.cnt);
  const ghost = new Map<number, number>();
  for (const [key, n] of reacted) {
    const [id, m] = key.split(":").map(Number);
    if (m >= curMonth || n < GHOST_REACTIONS || wrote.has(key)) continue;
    if (!ghost.has(id) || m < ghost.get(id)!) ghost.set(id, m);
  }
  for (const [id, m] of ghost) out.push([id, "ghost", Date.UTC(Math.floor((m + 1) / 12), (m + 1) % 12, 1) / 1000 - 7200]);

  // «Блудний вершок»: вийшов сам і повернувся (зайшов знову або знову написав).
  for (const l of leaves) {
    if (l.user_id <= 0) continue;
    let back: number | null = null;
    for (const j of joins) if (j.user_id === l.user_id && j.date > l.first && (back === null || j.date < back)) back = j.date;
    const after = (days.get(l.user_id) ?? []).find((d) => d > dayOf(l.first));
    if (after !== undefined && (back === null || dayStart(after) < back)) back = Math.max(dayStart(after), l.first + 1);
    if (back !== null) out.push([l.user_id, "prodigal", back]);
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

/** Нагороди, отримані в році year: для підсумку року. */
export function yearAwards(holders: Record<AwardId, AwardHolder[]>, year: number): Array<[AwardId, Pair[]]> {
  const from = Date.UTC(year, 0, 1) / 1000 - 7200;
  const to = Date.UTC(year + 1, 0, 1) / 1000 - 7200;
  return AWARDS.map((a): [AwardId, Pair[]] => [
    a,
    (holders[a] ?? []).filter((h) => h[2] >= from && h[2] < to).map((h): Pair => [h[0], h[2]]),
  ]).filter(([, list]) => list.length > 0);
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
    names: model.names,
    periods,
    wrap: model.wraps[id] ?? null,
    groupWrap: model.groupWrap ?? null,
    awards: model.awards ?? null,
  };
}
