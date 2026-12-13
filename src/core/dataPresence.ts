/**
 * Data presence (ADR-0018): why there is no bar at a requested time, and which real bar stands in.
 *
 * Two different situations look the same on screen ("no candle here") and must never be confused:
 *
 *  - `market-closed` — the session calendar says the market had no session then (weekend, holiday,
 *    overnight). Expected: the observable price at that moment IS the last close before it, so the
 *    caller snaps to that existing bar (never a later one: no look-ahead).
 *  - `missing` — the market WAS open and the expected bar is absent (provider gap, not loaded,
 *    failed load). Never papered over: the caller must say so; `earlierIndex` is only a proposal.
 *
 * Plus `not-loaded` (outside the loaded history: page first) and `unknown-session` (the calendar
 * does not cover that date, so it cannot tell closed from missing).
 *
 * Pure: bar keys and calendar arithmetic only. Returns codes, never words. Never invents a bar.
 */
import type { Bar, Interval } from './shared';
import { DAY, localDateKey, weekday } from './shared';
import type { SessionCalendar } from './calendar';
import { bucketOf, isIntraday, nextBucket } from './timeframes';
import { indexAtOrBefore, indexOfTime, lowerBound } from './series';

export type BarPresence =
  /** A bar exists for the requested time. */
  | { kind: 'exact'; index: number; barT: number }
  /** No session at the requested time; `barT` is the last bar that closed before it (it exists). */
  | { kind: 'market-closed'; index: number; barT: number; at: number }
  /** The market was open (by the calendar) and the expected bar `expectedT` is absent. */
  | { kind: 'missing'; at: number; expectedT: number; earlierIndex: number }
  /** Outside the loaded bars: `before` the first one (page back) or `after` the last one. */
  | { kind: 'not-loaded'; at: number; side: 'before' | 'after' | 'empty'; expectedT: number | null }
  /** The calendar does not cover that date: closed vs missing cannot be decided. */
  | { kind: 'unknown-session'; at: number; earlierIndex: number };

export type RangePresence =
  | { kind: 'has-data'; i0: number; i1: number }
  /** No session anywhere in [from, to]: show the last session before it (`index`). */
  | { kind: 'market-closed'; index: number; barT: number }
  /** Sessions in [from, to] (first expected bar `expectedT`) but no bars inside the loaded history. */
  | { kind: 'missing'; expectedT: number; earlierIndex: number }
  | { kind: 'not-loaded'; side: 'before' | 'after' | 'empty'; expectedT: number | null }
  | { kind: 'unknown-session'; earlierIndex: number };

function mondayOf(dayKey: number): number {
  return dayKey - ((weekday(dayKey) + 6) % 7) * DAY;
}

function dayOf(t: number, interval: Interval, cal: SessionCalendar): number {
  return isIntraday(interval) ? localDateKey(t, cal.zone) : t;
}

/** The bar key expected at time `t` (an instant for intraday, a date key for 1day/1week), or null when the market had no session. */
export function expectedBarAt(t: number, interval: Interval, cal: SessionCalendar): number | null {
  if (isIntraday(interval)) return bucketOf(t, interval, cal);
  if (interval === '1day') return cal.isTradingDay(t) ? t : null;
  const mon = mondayOf(t);
  return cal.tradingDaysBetween(mon, mon + 4 * DAY).length ? mon : null;
}

/**
 * Key of the last bar whose session ended at or before `t` while the market is closed at `t`.
 * Null when the market is open at `t` or the calendar cannot say.
 */
export function lastSessionBarBefore(t: number, interval: Interval, cal: SessionCalendar): number | null {
  if (expectedBarAt(t, interval, cal) !== null) return null;
  const day = dayOf(t, interval, cal);
  if (!cal.covers(day)) return null;
  if (interval === '1week') {
    const prev = cal.prevTradingDay(mondayOf(t));
    return cal.covers(prev) ? mondayOf(prev) : null;
  }
  let session = day;
  // intraday: a trading day after its close still belongs to that day's session
  if (!(isIntraday(interval) && cal.isTradingDay(day) && t >= cal.sessionClose(day))) session = cal.prevTradingDay(day);
  if (!cal.covers(session) || !cal.isTradingDay(session)) return null;
  return isIntraday(interval) ? bucketOf(cal.sessionClose(session) - 1, interval, cal) : session;
}

/** First expected bar key at or after `t` (the bar containing `t` if the market is open). */
export function firstExpectedAtOrAfter(t: number, interval: Interval, cal: SessionCalendar): number | null {
  const at = expectedBarAt(t, interval, cal);
  if (at !== null) return at;
  const before = lastSessionBarBefore(t, interval, cal);
  return before === null ? null : nextBucket(before, interval, cal);
}

/** Why there is (or is not) a bar at `t`, and which real bar stands in. See the module comment. */
export function resolveBarAt(bars: readonly Bar[], t: number, interval: Interval, cal: SessionCalendar): BarPresence {
  if (!bars.length) return { kind: 'not-loaded', at: t, side: 'empty', expectedT: expectedBarAt(t, interval, cal) };
  const first = bars[0].t;
  const last = bars[bars.length - 1].t;
  const expected = expectedBarAt(t, interval, cal);
  if (expected !== null) {
    const i = indexOfTime(bars, expected);
    if (i >= 0) return { kind: 'exact', index: i, barT: expected };
    if (expected < first) return { kind: 'not-loaded', at: t, side: 'before', expectedT: expected };
    if (expected > last) return { kind: 'not-loaded', at: t, side: 'after', expectedT: expected };
    return { kind: 'missing', at: t, expectedT: expected, earlierIndex: indexAtOrBefore(bars, expected) };
  }
  if (!cal.covers(dayOf(t, interval, cal))) return { kind: 'unknown-session', at: t, earlierIndex: indexAtOrBefore(bars, t) };
  const lc = lastSessionBarBefore(t, interval, cal);
  if (lc === null) return { kind: 'unknown-session', at: t, earlierIndex: indexAtOrBefore(bars, t) };
  if (lc < first) return { kind: 'not-loaded', at: t, side: 'before', expectedT: lc };
  if (lc > last) return { kind: 'not-loaded', at: t, side: 'after', expectedT: lc };
  const i = indexOfTime(bars, lc);
  // the last session's closing bar must exist: if it does not, that is missing data, not a closed market
  if (i < 0) return { kind: 'missing', at: t, expectedT: lc, earlierIndex: indexAtOrBefore(bars, lc) };
  return { kind: 'market-closed', index: i, barT: lc, at: t };
}

/** Bars of [from, to] (bar keys), or why there are none: closed market vs missing vs not loaded. */
export function resolveRange(bars: readonly Bar[], from: number, to: number, interval: Interval, cal: SessionCalendar): RangePresence {
  if (!bars.length) return { kind: 'not-loaded', side: 'empty', expectedT: firstExpectedAtOrAfter(from, interval, cal) };
  const i0 = lowerBound(bars, from);
  const i1 = indexAtOrBefore(bars, to);
  if (i0 <= i1) return { kind: 'has-data', i0, i1 };
  const first = firstExpectedAtOrAfter(from, interval, cal);
  if (first === null) return { kind: 'unknown-session', earlierIndex: i1 };
  if (first <= to) {
    // the market had a session inside the range and none of its bars are here
    if (to < bars[0].t) return { kind: 'not-loaded', side: 'before', expectedT: first };
    if (first > bars[bars.length - 1].t) return { kind: 'not-loaded', side: 'after', expectedT: first };
    return { kind: 'missing', expectedT: first, earlierIndex: i1 };
  }
  const p = resolveBarAt(bars, to, interval, cal);
  switch (p.kind) {
    case 'market-closed':
      return { kind: 'market-closed', index: p.index, barT: p.barT };
    case 'exact':
      return { kind: 'has-data', i0: p.index, i1: p.index };
    case 'missing':
      return { kind: 'missing', expectedT: p.expectedT, earlierIndex: p.earlierIndex };
    case 'not-loaded':
      return { kind: 'not-loaded', side: p.side, expectedT: p.expectedT };
    case 'unknown-session':
      return { kind: 'unknown-session', earlierIndex: p.earlierIndex };
  }
}
