/**
 * Fixed Anchor Compare math.
 *
 *   R_t = 100 * (P_t / P_anchor - 1)          price return in %, P_anchor > 0
 *   D_t = R_a,t - R_b,t                        difference in percentage points (not "impact")
 *
 * An anchor is an explicit model parameter: the CLOSE observed at a specific instant.
 * It is stored as that instant (plus the bar/interval where it was chosen), so it is
 * invariant under zoom, pan, resize and history prepends, and can be checked for
 * representability on other intervals instead of being silently re-based.
 */
import type { Bar, Interval } from './shared';
import type { SessionCalendar } from './market-data';
import { bucketOf, closeInstant, isIntraday, nextBucket } from './market-data';
import { indexOfTime, lowerBound } from './market-data';
import { DAY, isReceiptInterval, localDateKey } from './shared';

export interface AnchorSpec {
  /** UTC instant at which the anchor close is observed. */
  instant: number;
  /** Interval and bar key on which the user picked it (for display / provenance). */
  originInterval: Interval;
  originBarT: number;
  field: 'close';
}

export function pctChange(value: number, base: number): number {
  if (!(base > 0) || !Number.isFinite(base) || !Number.isFinite(value)) return NaN;
  // algebraically 100·(P/P0 − 1); this form avoids the extra rounding of the division-then-subtract
  return (100 * (value - base)) / base;
}

export function spreadPP(a: number, b: number): number {
  return a - b;
}

export function makeAnchor(barT: number, interval: Interval, cal: SessionCalendar): AnchorSpec {
  return { instant: closeInstant(barT, interval, cal), originInterval: interval, originBarT: barT, field: 'close' };
}

export type AnchorResolution =
  /** `asOf`: the market was closed at the anchor instant; `barT` is the last bar that closed before it. */
  | { ok: true; barT: number; asOf?: boolean }
  | { ok: false; reason: 'not-representable'; code: 'intraday-on-daily' | 'grid-mismatch' | 'no-session' | 'clock-mismatch-receipt' | 'clock-mismatch-source'; detail: string };

/** Instant at which bar `barT` opens (intraday keys are their open instant). */
function bucketOpen(barT: number, interval: Interval, cal: SessionCalendar): number {
  if (isIntraday(interval)) return barT;
  if (interval === '1day') return cal.sessionOpen(barT);
  for (let k = barT; k < barT + 7 * DAY; k += DAY) if (cal.isTradingDay(k)) return cal.sessionOpen(k);
  return barT + 7 * DAY;
}

/**
 * The last bar (on `interval`, by `cal`) that closed at or before `instant`, when the market is
 * CLOSED at `instant` (weekend, holiday, overnight). Null while the market is open — then the
 * bar in progress is the honest answer and must exist as data, not be replaced by an older one.
 * Pure calendar arithmetic: says which bar key to look for, never invents its value.
 */
export function lastClosedBar(instant: number, interval: Interval, cal: SessionCalendar): number | null {
  if (bucketOf(instant - 1, interval, cal) !== null) return null; // market open: not a closed-market case
  let day = localDateKey(instant - 1, cal.zone);
  if (!cal.covers(day)) return null;
  if (!(cal.isTradingDay(day) && instant >= cal.sessionClose(day))) day = cal.prevTradingDay(day);
  if (!cal.covers(day) || !cal.isTradingDay(day)) return null;
  const barT = bucketOf(cal.sessionClose(day) - 1, interval, cal);
  if (barT === null || closeInstant(barT, interval, cal) > instant) return null; // e.g. a week still open
  return barT;
}

/**
 * Find the bar key on `interval` whose close is observed exactly at the anchor instant.
 * If no such bar exists (e.g. an intraday anchor on the daily interval, or a 5-minute
 * anchor at 10:40 on the 15-minute grid), the anchor is not representable: callers must
 * explain this, never re-base silently.
 */
export function resolveAnchor(anchor: AnchorSpec, interval: Interval, cal: SessionCalendar): AnchorResolution {
  // ADR-0015 §5: receipt-time and source-time instants come from different clocks
  if (isReceiptInterval(interval) !== isReceiptInterval(anchor.originInterval)) {
    return {
      ok: false,
      reason: 'not-representable',
      ...(isReceiptInterval(interval)
        ? { code: 'clock-mismatch-receipt' as const, detail: 'Second bars are keyed by Tide receipt time; the base is a source-time instant: different clocks.' }
        : { code: 'clock-mismatch-source' as const, detail: 'The base was fixed on a receipt-time second bar; its instant is undefined on the source-time axis.' }),
    };
  }
  const probe = anchor.instant - 1; // last moment inside the bar that closes at `instant`
  const barT = bucketOf(probe, interval, cal);
  if (barT !== null && closeInstant(barT, interval, cal) === anchor.instant) return { ok: true, barT };
  if (!isIntraday(interval) && isIntraday(anchor.originInterval)) {
    return {
      ok: false,
      reason: 'not-representable',
      code: 'intraday-on-daily',
      detail: 'An intraday base cannot be a daily/weekly candle: its close is observed at another moment.',
    };
  }
  // Market closed at the anchor instant (weekend, holiday, overnight): the price observable at
  // that instant IS the last close before it. Not a shift and not a filled bar — no session, no bar.
  const closed = lastClosedBar(anchor.instant, interval, cal);
  if (closed !== null) return { ok: true, barT: closed, asOf: true };
  const day = localDateKey(probe, cal.zone);
  return {
    ok: false,
    reason: 'not-representable',
    code: day ? 'grid-mismatch' : 'no-session',
    detail: `No candle on this interval closes exactly at the base moment (${day ? 'the bar grids differ' : 'no session'}).`,
  };
}

export type CommonBase =
  | {
      ok: true;
      barT: number;
      bases: number[];
      shifted: boolean;
      /**
       * Per series: the bar key whose close is the base when it differs from `barT` — the series'
       * market was closed at the base instant, so its last close before it is the observable price
       * (as-of). `null` = exact bar at `barT`. Only produced when calendars are given.
       */
      asOf: (number | null)[];
    }
  | { ok: false; reason: 'not-loaded' | 'no-common-observation' | 'invalid-base'; detail: string };

/**
 * Calendars of the compared series (index-aligned with `series`; [0] = primary) and the interval.
 * Without them only exact bar keys match (strict policy, as before).
 */
export interface ClosedMarketPolicy {
  interval: Interval;
  calendars: readonly (SessionCalendar | null)[];
}

/**
 * As-of base for one series whose bar at the base key is absent: allowed only when that series'
 * market had no session at the base instant AND no expected bar between its last bar and that
 * instant is missing. A gap inside the series' own session is NOT bridged (that would hide data).
 */
function closedMarketBase(bars: readonly Bar[], t: number, instant: number, interval: Interval, cal: SessionCalendar): number {
  if (bucketOf(instant - 1, interval, cal) !== null) return -1; // its market was open: a real gap
  let j = lowerBound(bars, t) - 1;
  while (j >= 0 && closeInstant(bars[j].t, interval, cal) > instant) j--;
  if (j < 0) return -1;
  const next = nextBucket(bars[j].t, interval, cal);
  return bucketOpen(next, interval, cal) >= instant ? j : -1;
}

/**
 * Common admissible base: the latest bar key <= target where EVERY series has a real
 * observation with a positive close. With `closed` (calendars), a series whose market was closed
 * at the base instant uses its last close before it (as-of; reported in `asOf`) — non-trading
 * time is normal and does not disable the comparison; a missing bar inside its session still does. Never looks forward (no look-ahead), never uses
 * nearest-neighbour from the future. Policy: `maxBack` = 0 by default — the base is NOT
 * shifted implicitly; the UI proposes the nearest earlier common bar and the user decides.
 */
export function commonBase(series: readonly (readonly Bar[])[], targetT: number, maxBack = 0, closed?: ClosedMarketPolicy): CommonBase {
  const primary = series[0];
  if (!primary || primary.length === 0) return { ok: false, reason: 'not-loaded', detail: 'No data in the primary series.' };
  if (targetT < primary[0].t) return { ok: false, reason: 'not-loaded', detail: 'The base is earlier than the loaded history.' };
  let i = lowerBound(primary, targetT);
  if (i >= primary.length || primary[i].t > targetT) i--;
  for (let step = 0; step <= maxBack && i >= 0; step++, i--) {
    const t = primary[i].t;
    const bases: number[] = [];
    const asOf: (number | null)[] = [];
    const cal0 = closed?.calendars[0] ?? null;
    const instant = closed && cal0 ? closeInstant(t, closed.interval, cal0) : null;
    let ok = true;
    for (let k = 0; k < series.length; k++) {
      const s = series[k];
      let j = indexOfTime(s, t);
      let shiftedKey: number | null = null;
      const calK = closed?.calendars[k] ?? null;
      if (j < 0 && k > 0 && closed && calK && instant !== null) {
        j = closedMarketBase(s, t, instant, closed.interval, calK);
        if (j >= 0) shiftedKey = s[j].t;
      }
      if (j < 0) {
        ok = false;
        break;
      }
      bases.push(s[j].c);
      asOf.push(shiftedKey);
    }
    if (!ok) continue;
    if (bases.some((b) => !(b > 0) || !Number.isFinite(b))) {
      return { ok: false, reason: 'invalid-base', detail: 'The base value is not positive — normalisation is impossible.' };
    }
    return { ok: true, barT: t, bases, shifted: t !== targetT, asOf };
  }
  return {
    ok: false,
    reason: 'no-common-observation',
    detail: 'No observation common to all series near the chosen base.',
  };
}

/** Value of `bars` at exactly bar key t (no forward fill), or null. */
export function valueAt(bars: readonly Bar[], t: number): number | null {
  const j = indexOfTime(bars, t);
  return j < 0 ? null : bars[j].c;
}
