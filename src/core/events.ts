/**
 * Event Compare: daily session alignment and per-event normalized trajectories.
 *
 * Session index (relative trading sessions, NOT calendar time and NOT an exact instant):
 *   -1  last completed regular-session close BEFORE publication (the event's own base)
 *    0  first reacting trading session (its close includes the overnight gap)
 *   +k  k-th trading session after session 0
 *
 * Timing rules (publication date D, exchange-local):
 *   bmo  before open      → -1 = last trading day < D,  0 = first trading day >= D
 *   amc  after close      → -1 = last trading day <= D, 0 = first trading day > D
 *   dmh  during session   → -1 = last trading day < D,  0 = D (session 0 contains pre-release trading)
 *   unknown               → excluded from precise comparison (no invented 09:30/16:00)
 * Weekends/holidays come from the supplied calendar. Missing bars stay missing (null).
 * Results describe temporal association only, not causation.
 */
import type { Bar, EarningsFigures, MarketEvent } from './shared';
import type { SessionCalendar } from './market-data';
import { dateKey, isoDate } from './shared';
import { indexOfTime } from './market-data';
import { pctChange } from './normalize';

/** Machine-readable codes; the SDK words them per locale (ADR-0016). `detail`/`note` are English diagnostics. */
export type AlignNoteCode = 'ex-date' | 'split-effective' | 'unknown-time' | 'non-trading-day' | 'during-session';
export type AlignFailCode = 'outside-calendar' | 'dmh-non-trading-day' | 'unknown-timing';

export type Alignment =
  | { ok: true; base: number; react: number; note?: string; noteCode?: AlignNoteCode }
  | { ok: false; reason: 'unknown-timing' | 'outside-calendar'; code: AlignFailCode; detail: string };

export function alignEvent(ev: MarketEvent, cal: SessionCalendar): Alignment {
  const D = dateKey(ev.date);
  if (!cal.covers(D)) {
    return { ok: false, reason: 'outside-calendar', code: 'outside-calendar', detail: 'The date is outside the known trading calendar.' };
  }
  if (ev.type === 'dividend' || ev.type === 'split') {
    // ex-date / effective date: from that session's open the share trades without the dividend
    // (or at the new share count) — base = previous close, reaction = that session
    const react = cal.isTradingDay(D) ? D : cal.nextTradingDay(D);
    return {
      ok: true,
      base: cal.prevTradingDay(react),
      react,
      note: ev.type === 'dividend' ? 'Ex-date: from this session’s open the share trades without the dividend.' : 'The split’s effective date.',
      noteCode: ev.type === 'dividend' ? 'ex-date' : 'split-effective',
    };
  }
  if (ev.timing === 'unknown' && ev.type !== 'earnings') {
    // filing / rating / release without a time of day: measure from the close BEFORE that day so the
    // reaction cannot be missed; session 0 may include trading before the publication
    const react = cal.isTradingDay(D) ? D : cal.nextTradingDay(D);
    return {
      ok: true,
      base: cal.prevTradingDay(react),
      react,
      note: cal.isTradingDay(D)
        ? 'Publication time unknown: session 0 may include trading before the publication.'
        : 'Published on a non-trading day: the reaction is the first session after it.',
      noteCode: cal.isTradingDay(D) ? 'unknown-time' : 'non-trading-day',
    };
  }
  switch (ev.timing) {
    case 'bmo': {
      const react = cal.isTradingDay(D) ? D : cal.nextTradingDay(D);
      return { ok: true, base: cal.prevTradingDay(D), react };
    }
    case 'amc': {
      const base = cal.isTradingDay(D) ? D : cal.prevTradingDay(D);
      return { ok: true, base, react: cal.nextTradingDay(D) };
    }
    case 'dmh': {
      if (!cal.isTradingDay(D)) {
        return { ok: false, reason: 'unknown-timing', code: 'dmh-non-trading-day', detail: 'Published "during the session" on a non-trading day — the timing is ambiguous.' };
      }
      return {
        ok: true,
        base: cal.prevTradingDay(D),
        react: D,
        note: 'Published during the session: session 0 includes trading before the publication.',
        noteCode: 'during-session',
      };
    }
    default:
      return {
        ok: false,
        reason: 'unknown-timing',
        code: 'unknown-timing',
        detail: 'Publication time unknown — the first reacting session cannot be determined without assumptions.',
      };
  }
}

export interface TrajectoryPoint {
  /** Relative session index. */
  k: number;
  /** Trading date of that session (date key). */
  day: number;
  close: number | null;
  /** % change vs the event's own base close (session -1), null if bar missing. */
  pct: number | null;
  /** true when the session lies after the last loaded/available bar (not extrapolated). */
  future: boolean;
}

export type Trajectory =
  | {
      ok: true;
      eventId: string;
      baseDay: number;
      reactDay: number;
      baseClose: number;
      points: TrajectoryPoint[];
      missing: number;
      incomplete: boolean;
      note?: string;
    }
  | { ok: false; eventId: string; reason: string; code: AlignFailCode | 'missing-base'; baseDay?: number; detail: string };

/**
 * Trajectory of daily closes for sessions [pre .. post] (pre <= -1), relative to the event's
 * own session -1 close. `dailyBars` keys are date keys.
 */
export function eventTrajectory(
  ev: MarketEvent,
  dailyBars: readonly Bar[],
  cal: SessionCalendar,
  win: { pre: number; post: number },
): Trajectory {
  const a = alignEvent(ev, cal);
  if (!a.ok) return { ok: false, eventId: ev.id, reason: a.reason, code: a.code, detail: a.detail };
  const bi = indexOfTime(dailyBars, a.base);
  if (bi < 0) {
    return {
      ok: false,
      eventId: ev.id,
      reason: 'missing-base',
      code: 'missing-base',
      baseDay: a.base,
      detail: `No close for the base session ${isoDate(a.base)} — the event cannot be normalised.`,
    };
  }
  const baseClose = dailyBars[bi].c;
  const lastDay = dailyBars.length ? dailyBars[dailyBars.length - 1].t : -Infinity;
  const points: TrajectoryPoint[] = [];
  let missing = 0;
  let incomplete = false;
  const pre = Math.min(-1, win.pre);
  for (let k = pre; k <= win.post; k++) {
    // -1 → base, 0 → react, k>0 → react shifted, k<-1 → base shifted back
    const day = k === -1 ? a.base : k < -1 ? cal.shiftTradingDays(a.base, k + 1) : cal.shiftTradingDays(a.react, k);
    const future = day > lastDay;
    const j = future ? -1 : indexOfTime(dailyBars, day);
    const close = j >= 0 ? dailyBars[j].c : null;
    if (future) incomplete = true;
    else if (close === null) missing++;
    points.push({ k, day, close, pct: close === null ? null : pctChange(close, baseClose), future });
  }
  return { ok: true, eventId: ev.id, baseDay: a.base, reactDay: a.react, baseClose, points, missing, incomplete, note: a.note };
}

/** Session-0 reaction split into overnight gap and in-session move (both vs base close). */
export function reactionSummary(ev: MarketEvent, dailyBars: readonly Bar[], cal: SessionCalendar) {
  const a = alignEvent(ev, cal);
  if (!a.ok) return null;
  const bi = indexOfTime(dailyBars, a.base);
  const ri = indexOfTime(dailyBars, a.react);
  if (bi < 0 || ri < 0) return { alignment: a, base: bi >= 0 ? dailyBars[bi] : null, react: ri >= 0 ? dailyBars[ri] : null, day0: null, gap: null };
  const base = dailyBars[bi];
  const react = dailyBars[ri];
  return {
    alignment: a,
    base,
    react,
    day0: pctChange(react.c, base.c),
    gap: pctChange(react.o, base.c),
  };
}

/** Previous events of the same type for the same symbol, newest first. */
export function previousEvents(all: readonly MarketEvent[], ev: MarketEvent): MarketEvent[] {
  return all
    .filter((e) => e.symbol === ev.symbol && e.type === ev.type && e.date < ev.date)
    .sort((a, b) => (a.date < b.date ? 1 : -1));
}

/** How the reported EPS compares with the consensus estimate. */
export interface EpsSurprise {
  actual: number;
  estimate: number;
  /** actual − estimate, currency per share. */
  diff: number;
  /** diff as % of |estimate| (the convention data vendors use); null when the estimate is 0. */
  pct: number | null;
  /** beat / miss, or inline when they match to the cent. */
  verdict: 'beat' | 'miss' | 'inline';
}

/** EPS surprise of a release, or null when the actual or the estimate is not published. */
export function epsSurprise(f: EarningsFigures | undefined): EpsSurprise | null {
  if (!f || f.epsActual === null || f.epsEstimate === null) return null;
  if (!Number.isFinite(f.epsActual) || !Number.isFinite(f.epsEstimate)) return null;
  const diff = f.epsActual - f.epsEstimate;
  const cents = Math.round(diff * 100);
  return {
    actual: f.epsActual,
    estimate: f.epsEstimate,
    diff,
    pct: f.epsEstimate === 0 ? null : (diff / Math.abs(f.epsEstimate)) * 100,
    verdict: cents > 0 ? 'beat' : cents < 0 ? 'miss' : 'inline',
  };
}
