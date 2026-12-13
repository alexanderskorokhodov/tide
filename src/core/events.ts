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
import type { Bar, MarketEvent } from './types';
import type { SessionCalendar } from './calendar';
import { dateKey, isoDate } from './time';
import { indexOfTime } from './series';
import { pctChange } from './normalize';

export type Alignment =
  | { ok: true; base: number; react: number; note?: string }
  | { ok: false; reason: 'unknown-timing' | 'outside-calendar'; detail: string };

export function alignEvent(ev: MarketEvent, cal: SessionCalendar): Alignment {
  const D = dateKey(ev.date);
  if (!cal.covers(D)) {
    return { ok: false, reason: 'outside-calendar', detail: 'Дата вне известного торгового календаря.' };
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
        return { ok: false, reason: 'unknown-timing', detail: 'Публикация «во время сессии» в неторговый день — время неоднозначно.' };
      }
      return {
        ok: true,
        base: cal.prevTradingDay(D),
        react: D,
        note: 'Публикация во время сессии: сессия 0 включает торговлю до публикации.',
      };
    }
    default:
      return {
        ok: false,
        reason: 'unknown-timing',
        detail: 'Время публикации неизвестно — нельзя определить первую реагирующую сессию без допущений.',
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
  | { ok: false; eventId: string; reason: string; detail: string };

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
  if (!a.ok) return { ok: false, eventId: ev.id, reason: a.reason, detail: a.detail };
  const bi = indexOfTime(dailyBars, a.base);
  if (bi < 0) {
    return {
      ok: false,
      eventId: ev.id,
      reason: 'missing-base',
      detail: `Нет close базовой сессии ${isoDate(a.base)} — событие нельзя нормализовать.`,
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
