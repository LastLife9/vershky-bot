// Перегляд повідомлень по черзі (за номером): нагороди, для яких важливий порядок і час доби, і рекорди року.
// Стан зберігається в таблиці scan_state, тож кожне повідомлення переглядається один раз;
// імпорт історії стирає стан, і перегляд починається спочатку.
import type { Earned } from "./stats";

/** Повідомлення для перегляду: id, автор, unix-дата, тема, альбом, чи є на ньому реакції інших (0/1). */
export interface ScanRow {
  id: number;
  a: number;
  d: number;
  t: number | null;
  g: string | null;
  x: number;
}

/** Рекорди одного року. */
export interface YearScan {
  /** Повідомлення за годинами доби (київський час), альбом = 1. */
  hours: number[];
  /** Найдовший монолог: [автор, повідомлень поспіль, unix-дата останнього]. */
  mono: [number, number, number] | null;
  /** Скільки повідомлень кожен написав уночі (02:00–05:00). */
  night: Record<string, number>;
  /** Скільки разів кожен першим написав після доби тиші. */
  necro: Record<string, number>;
}

export interface ScanState {
  v: 1;
  cursor: number;
  /** Дата останнього повідомлення людини. */
  last: number | null;
  /** Поточна серія в кожній темі: [автор, скільки поспіль, альбом останнього]. */
  runs: Record<string, [number, number, string | null]>;
  /** Повідомлення автора поспіль без жодної реакції: [скільки, альбом останнього, чи є реакція на цьому альбомі]. */
  voids: Record<string, [number, string | null, number]>;
  /** Нічні повідомлення за весь час. */
  nights: Record<string, number>;
  years: Record<string, YearScan>;
}

export const NIGHT_FROM = 2;
export const NIGHT_TO = 5;
export const NIGHT_MSGS = 30;
export const MONO_MSGS = 15;
export const VOID_MSGS = 20;
export const SILENCE_S = 86400;

export const emptyScan = (): ScanState => ({ v: 1, cursor: 0, last: null, runs: {}, voids: {}, nights: {}, years: {} });

/** Зсув київського часу від UTC у секундах: літній час — з останньої неділі березня до останньої неділі жовтня (01:00 UTC). */
export function kyivOffset(u: number): number {
  const y = new Date(u * 1000).getUTCFullYear();
  const lastSunday = (month: number) => {
    const d = new Date(Date.UTC(y, month + 1, 0));
    return Date.UTC(y, month, d.getUTCDate() - d.getUTCDay()) / 1000 + 3600;
  };
  return u >= lastSunday(2) && u < lastSunday(9) ? 10800 : 7200;
}

export const kyivHour = (u: number) => Math.floor((((u + kyivOffset(u)) % 86400) + 86400) % 86400 / 3600);
const yearOf = (u: number) => new Date((u + kyivOffset(u)) * 1000).getUTCFullYear();

function year(s: ScanState, u: number): YearScan {
  const k = String(yearOf(u));
  return (s.years[k] ??= { hours: new Array(24).fill(0), mono: null, night: {}, necro: {} });
}

/**
 * Переглядає наступні повідомлення (за зростанням id) і повертає нагороди, умову яких щойно виконано.
 * Повідомлення ботів пропускаються: вони не перебивають монолог і не порушують тишу.
 */
export function scan(s: ScanState, rows: ScanRow[], bots: Set<number>): Earned[] {
  const out: Earned[] = [];
  for (const r of rows) {
    s.cursor = Math.max(s.cursor, r.id);
    if (bots.has(r.a)) continue;
    const y = year(s, r.d);
    const key = String(r.t ?? 0);
    const run = s.runs[key];
    // Частина альбому, що вже почався: окремим повідомленням не рахується.
    const albumPart = r.g !== null && run !== undefined && run[0] === r.a && run[2] === r.g;

    // «Голос у порожнечу»: свої повідомлення поспіль без реакцій (альбом — одне, з реакцією хоч на одній частині).
    if (r.a > 0) {
      const v = (s.voids[r.a] ??= [0, null, 0]);
      if (r.g !== null && v[1] === r.g) {
        if (r.x && !v[2]) { v[0] = 0; v[2] = 1; }
      } else {
        v[0] = r.x ? 0 : v[0] + 1;
        v[1] = r.g;
        v[2] = r.x ? 1 : 0;
        if (v[0] === VOID_MSGS) out.push([r.a, "void", r.d]);
      }
    }
    if (albumPart) continue;

    // «Некромант»: першим написав після доби тиші в усій групі.
    if (s.last !== null && r.d - s.last >= SILENCE_S && r.a > 0) {
      out.push([r.a, "necro", r.d]);
      y.necro[r.a] = (y.necro[r.a] ?? 0) + 1;
    }
    s.last = Math.max(s.last ?? r.d, r.d);

    // Години доби і «Нічна зміна».
    const h = kyivHour(r.d);
    y.hours[h]++;
    if (h >= NIGHT_FROM && h < NIGHT_TO && r.a > 0) {
      y.night[r.a] = (y.night[r.a] ?? 0) + 1;
      s.nights[r.a] = (s.nights[r.a] ?? 0) + 1;
      if (s.nights[r.a] === NIGHT_MSGS) out.push([r.a, "night", r.d]);
    }

    // «Монолог»: повідомлення поспіль у темі, і ніхто не вклинився.
    if (run && run[0] === r.a) { run[1]++; run[2] = r.g; } else s.runs[key] = [r.a, 1, r.g];
    const n = s.runs[key][1];
    if (r.a > 0) {
      if (n === MONO_MSGS) out.push([r.a, "mono", r.d]);
      if (n >= 3 && (!y.mono || n > y.mono[1])) y.mono = [r.a, n, r.d];
    }
  }
  return out;
}
