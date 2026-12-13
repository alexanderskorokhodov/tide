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
import type { Bar, Interval } from './types';
import type { SessionCalendar } from './calendar';
import { bucketOf, closeInstant, isIntraday } from './timeframes';
import { indexOfTime, lowerBound } from './series';
import { localDateKey } from './time';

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
  | { ok: true; barT: number }
  | { ok: false; reason: 'not-representable'; detail: string };

/**
 * Find the bar key on `interval` whose close is observed exactly at the anchor instant.
 * If no such bar exists (e.g. an intraday anchor on the daily interval, or a 5-minute
 * anchor at 10:40 on the 15-minute grid), the anchor is not representable: callers must
 * explain this, never re-base silently.
 */
export function resolveAnchor(anchor: AnchorSpec, interval: Interval, cal: SessionCalendar): AnchorResolution {
  const probe = anchor.instant - 1; // last moment inside the bar that closes at `instant`
  const barT = bucketOf(probe, interval, cal);
  if (barT !== null && closeInstant(barT, interval, cal) === anchor.instant) return { ok: true, barT };
  if (!isIntraday(interval) && isIntraday(anchor.originInterval)) {
    return {
      ok: false,
      reason: 'not-representable',
      detail: 'Внутридневную базу нельзя представить дневной/недельной свечой: её close наблюдается в другой момент.',
    };
  }
  const day = localDateKey(probe, cal.timezone);
  return {
    ok: false,
    reason: 'not-representable',
    detail: `На этом интервале нет свечи, закрывающейся ровно в момент базы (${day ? 'сетка баров не совпадает' : 'нет сессии'}).`,
  };
}

export type CommonBase =
  | { ok: true; barT: number; bases: number[]; shifted: boolean }
  | { ok: false; reason: 'not-loaded' | 'no-common-observation' | 'invalid-base'; detail: string };

/**
 * Common admissible base: the latest bar key <= target where EVERY series has a real
 * observation with a positive close. Never looks forward (no look-ahead), never uses
 * nearest-neighbour from the future. Policy: `maxBack` = 0 by default — the base is NOT
 * shifted implicitly; the UI proposes the nearest earlier common bar and the user decides.
 */
export function commonBase(series: readonly (readonly Bar[])[], targetT: number, maxBack = 0): CommonBase {
  const primary = series[0];
  if (!primary || primary.length === 0) return { ok: false, reason: 'not-loaded', detail: 'Нет данных основного ряда.' };
  if (targetT < primary[0].t) return { ok: false, reason: 'not-loaded', detail: 'База раньше загруженной истории.' };
  let i = lowerBound(primary, targetT);
  if (i >= primary.length || primary[i].t > targetT) i--;
  for (let step = 0; step <= maxBack && i >= 0; step++, i--) {
    const t = primary[i].t;
    const bases: number[] = [];
    let ok = true;
    for (const s of series) {
      const j = indexOfTime(s, t);
      if (j < 0) {
        ok = false;
        break;
      }
      bases.push(s[j].c);
    }
    if (!ok) continue;
    if (bases.some((b) => !(b > 0) || !Number.isFinite(b))) {
      return { ok: false, reason: 'invalid-base', detail: 'Базовое значение не положительно — нормализация невозможна.' };
    }
    return { ok: true, barT: t, bases, shifted: t !== targetT };
  }
  return {
    ok: false,
    reason: 'no-common-observation',
    detail: 'Нет общей точки наблюдения у всех рядов рядом с выбранной базой.',
  };
}

/** Value of `bars` at exactly bar key t (no forward fill), or null. */
export function valueAt(bars: readonly Bar[], t: number): number | null {
  const j = indexOfTime(bars, t);
  return j < 0 ? null : bars[j].c;
}
