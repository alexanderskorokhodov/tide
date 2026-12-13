import { describe, expect, it } from 'vitest';
import { SessionCalendar } from '../src/core/calendar';
import { XNYS } from '../src/data/calendars';
import { ianaZone } from '../src/platform/zone';
import { alignEvent, epsSurprise, eventTrajectory, previousEvents, reactionSummary } from '../src/core/events';
import { dateKey, isoDate } from '../src/core/time';
import type { Bar, MarketEvent } from '../src/core/types';

const cal = new SessionCalendar(XNYS, ianaZone(XNYS.timezone));
const ev = (date: string, timing: MarketEvent['timing'], id = date): MarketEvent => ({ id, symbol: 'X', type: 'earnings', date, timing, source: 'test' });
const sessions = (e: MarketEvent) => {
  const a = alignEvent(e, cal);
  return a.ok ? [isoDate(a.base), isoDate(a.react)] : a.reason;
};

describe('event session alignment', () => {
  it('BMO → same session; base = previous session close', () => {
    expect(sessions(ev('2026-07-23', 'bmo'))).toEqual(['2026-07-22', '2026-07-23']);
  });
  it('AMC on Friday → reacting session Monday', () => {
    expect(sessions(ev('2025-07-25', 'amc'))).toEqual(['2025-07-25', '2025-07-28']);
  });
  it('AMC before Good Friday holiday → Monday', () => {
    expect(sessions(ev('2026-04-02', 'amc'))).toEqual(['2026-04-02', '2026-04-06']);
  });
  it('BMO dated on a Saturday → next trading session', () => {
    expect(sessions(ev('2026-12-12', 'bmo'))).toEqual(['2026-12-11', '2026-12-14']);
  });
  it('AMC on early-close Christmas Eve → Monday after the holiday', () => {
    expect(sessions(ev('2026-12-24', 'amc'))).toEqual(['2026-12-24', '2026-12-28']);
  });
  it('DMH → mixed session 0 with a note; on a non-trading day it is rejected', () => {
    const a = alignEvent(ev('2026-12-08', 'dmh'), cal);
    expect(a.ok && isoDate(a.react)).toBe('2026-12-08');
    expect(a.ok && a.note).toBeTruthy();
    expect(alignEvent(ev('2026-11-26', 'dmh'), cal).ok).toBe(false);
  });
  it('unknown timing and dates outside the calendar are excluded, not guessed', () => {
    expect(sessions(ev('2026-12-08', 'unknown'))).toBe('unknown-timing');
    expect(sessions(ev('2028-01-14', 'bmo'))).toBe('outside-calendar');
  });
});

describe('event trajectories', () => {
  const closes: [string, number][] = [
    ['2026-11-24', 198],
    ['2026-11-25', 200],
    ['2026-11-27', 210],
    ['2026-12-01', 190],
    ['2026-12-02', 205],
  ];
  const daily: Bar[] = closes.map(([x, c]) => ({ t: dateKey(x), o: c, h: c, l: c, c, v: 1 }));

  it('normalizes to the event own base; a missing session stays missing (not shifted)', () => {
    const tr = eventTrajectory(ev('2026-11-25', 'amc'), daily, cal, { pre: -1, post: 3 });
    expect(tr.ok).toBe(true);
    if (!tr.ok) return;
    expect(tr.points.map((p) => [p.k, isoDate(p.day), p.pct])).toEqual([
      [-1, '2026-11-25', 0],
      [0, '2026-11-27', 5],
      [1, '2026-11-30', null],
      [2, '2026-12-01', -5],
      [3, '2026-12-02', 2.5],
    ]);
    expect(tr.missing).toBe(1);
  });

  it('missing base bar → unavailable, no fallback to an earlier close', () => {
    const tr = eventTrajectory(ev('2026-11-30', 'bmo'), [daily[1], { t: dateKey('2026-11-30'), o: 206, h: 206, l: 206, c: 206, v: 1 }], cal, { pre: -1, post: 3 });
    expect(tr).toMatchObject({ ok: false, reason: 'missing-base' });
  });

  it('sessions after the available data are marked incomplete, not extrapolated', () => {
    const tr = eventTrajectory(ev('2026-12-01', 'amc'), daily, cal, { pre: -1, post: 3 });
    expect(tr.ok && tr.incomplete).toBe(true);
    if (tr.ok) expect(tr.points.filter((p) => p.future).every((p) => p.pct === null)).toBe(true);
  });

  it('reaction summary splits overnight gap and session-0 close', () => {
    const bars: Bar[] = [
      { t: dateKey('2026-11-25'), o: 199, h: 201, l: 198, c: 200, v: 1 },
      { t: dateKey('2026-11-27'), o: 212, h: 215, l: 207, c: 210, v: 1 },
    ];
    const s = reactionSummary(ev('2026-11-25', 'amc'), bars, cal)!;
    expect(s.gap).toBeCloseTo(6, 12);
    expect(s.day0).toBeCloseTo(5, 12);
  });

  it('previous events: same symbol and type, strictly earlier, newest first', () => {
    const all = [ev('2026-01-29', 'amc', 'a'), ev('2026-04-02', 'amc', 'b'), ev('2026-07-23', 'bmo', 'c'), { ...ev('2026-05-01', 'amc', 'z'), symbol: 'Y' }];
    expect(previousEvents(all, all[2]).map((e) => e.id)).toEqual(['b', 'a']);
  });
});

describe('EPS surprise (domain/research)', () => {
  // live Twelve Data /earnings for AAPL, 2026-12-13: [estimate, actual, provider surprise_prc]
  const live: [number, number, number][] = [
    [1.98, 2.1, 6.06],
    [1.89, 2.02, 6.88],
    [1.94, 2.01, 3.61],
    [2.67, 2.84, 6.37],
    [1.77, 1.85, 4.52],
  ];
  it('matches the provider surprise % (diff / |estimate|) on live AAPL figures', () => {
    for (const [est, act, prc] of live) {
      const s = epsSurprise({ epsActual: act, epsEstimate: est, currency: 'USD' })!;
      expect(s.verdict).toBe('beat');
      expect(s.pct!).toBeCloseTo(prc, 2);
    }
  });
  it('miss, in-line to the cent, negative estimate, missing figures', () => {
    expect(epsSurprise({ epsActual: 0.9, epsEstimate: 1, currency: 'USD' })).toMatchObject({ verdict: 'miss' });
    expect(epsSurprise({ epsActual: 1.0004, epsEstimate: 1, currency: 'USD' })?.verdict).toBe('inline');
    expect(epsSurprise({ epsActual: -0.1, epsEstimate: -0.2, currency: 'USD' })?.pct).toBeCloseTo(50, 9);
    expect(epsSurprise({ epsActual: 0.1, epsEstimate: 0, currency: 'USD' })?.pct).toBeNull();
    expect(epsSurprise({ epsActual: null, epsEstimate: 1, currency: 'USD' })).toBeNull();
    expect(epsSurprise(undefined)).toBeNull();
  });
});
