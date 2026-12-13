/**
 * Time-axis label selection: each bar gets a weight by the calendar boundary it starts
 * (year > month > day > hour > 30m > 15m > 5m > 1m); labels are picked greedily by weight
 * with a minimum pixel spacing. Pure; formatting is done by the renderer.
 */
import type { Bar, Interval } from './types';
import { isIntraday } from './timeframes';
import { zonedParts } from './time';

export const TickWeight = {
  Minute: 1,
  FiveMin: 2,
  FifteenMin: 3,
  HalfHour: 4,
  Hour: 5,
  Day: 6,
  Month: 7,
  Year: 8,
} as const;

interface Parts {
  y: number;
  m: number;
  d: number;
  hh: number;
  mm: number;
}

function partsOf(t: number, interval: Interval, tz: string): Parts {
  if (!isIntraday(interval)) {
    const d = new Date(t);
    return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), hh: 0, mm: 0 };
  }
  const p = zonedParts(t, tz);
  return { y: p.y, m: p.m, d: p.d, hh: p.hh, mm: p.mm };
}

function weight(prev: Parts | null, cur: Parts): number {
  if (!prev || prev.y !== cur.y) return TickWeight.Year;
  if (prev.m !== cur.m) return TickWeight.Month;
  if (prev.d !== cur.d) return TickWeight.Day;
  if (prev.hh !== cur.hh) return TickWeight.Hour;
  if (cur.mm % 30 === 0) return TickWeight.HalfHour;
  if (cur.mm % 15 === 0) return TickWeight.FifteenMin;
  if (cur.mm % 5 === 0) return TickWeight.FiveMin;
  return TickWeight.Minute;
}

export interface TimeTick {
  index: number;
  t: number;
  weight: number;
}

/**
 * @param xOf maps a bar index to pixel x.
 */
export function selectTimeTicks(
  bars: readonly Bar[],
  from: number,
  to: number,
  interval: Interval,
  tz: string,
  xOf: (i: number) => number,
  minSpacingPx = 72,
): TimeTick[] {
  const lo = Math.max(0, from);
  const hi = Math.min(bars.length - 1, to);
  if (hi < lo) return [];
  const cands: TimeTick[] = [];
  let prev: Parts | null = lo > 0 ? partsOf(bars[lo - 1].t, interval, tz) : null;
  for (let i = lo; i <= hi; i++) {
    const p = partsOf(bars[i].t, interval, tz);
    cands.push({ index: i, t: bars[i].t, weight: weight(prev, p) });
    prev = p;
  }
  // greedy by weight desc, then by index
  const order = [...cands].sort((a, b) => b.weight - a.weight || a.index - b.index);
  const chosen: TimeTick[] = [];
  const xs: number[] = [];
  for (const c of order) {
    const x = xOf(c.index);
    if (xs.every((ox) => Math.abs(ox - x) >= minSpacingPx)) {
      chosen.push(c);
      xs.push(x);
    }
  }
  return chosen.sort((a, b) => a.index - b.index);
}
