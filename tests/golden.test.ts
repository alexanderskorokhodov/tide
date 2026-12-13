/**
 * Language-neutral golden vectors from docs/architecture/golden (computed independently of
 * this implementation). This file only ADAPTS their shapes to the current API; expectations
 * are read from the JSON as-is. Cases that target not-yet-implemented model concepts
 * (SeriesKey mismatch, ResearchSnapshot schema, suggestion objects) are listed as skipped.
 */
import { ianaZone } from '../src/platform/zone';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SessionCalendar, type CalendarSpec } from '../src/core/calendar';
import { SeriesStore } from '../src/core/series';
import { commonBase, makeAnchor, pctChange, resolveAnchor, spreadPP, valueAt } from '../src/core/normalize';
import { alignEvent, eventTrajectory } from '../src/core/events';
import { findGaps } from '../src/core/timeframes';
import { TimeScale } from '../src/core/timeScale';
import { dateKey, isoDate } from '../src/core/time';
import type { Bar, MarketEvent } from '../src/core/types';

const dir = resolve(__dirname, '../docs/architecture/golden');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const load = (f: string): any => JSON.parse(readFileSync(resolve(dir, f), 'utf8'));
const num = (v: unknown) => (v === 'NaN' ? NaN : v === 'Infinity' ? Infinity : (v as number));

// ---- calendar adapter: declared holidays/early closes → SessionCalendar spec
const calJson = load('calendar-xtst-2026q4.json');
const spec: CalendarSpec = {
  id: calJson.mic,
  timezone: calJson.zoneId,
  open: '09:30',
  close: '16:00',
  weekend: [0, 6],
  holidays: calJson.holidays.map((h: { date: string }) => h.date),
  earlyCloses: Object.fromEntries(calJson.sessions.filter((s: { early: boolean }) => s.early).map((s: { date: string }) => [s.date, '13:00'])),
  validFrom: calJson.from,
  validTo: calJson.to,
};
const cal = new SessionCalendar(spec, ianaZone(spec.timezone));
const tol = 1e-9;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const toBar = (b: any): Bar => ({
  t: b.key.kind === 'dated' ? dateKey(b.key.date) : b.key.open,
  o: num(b.open),
  h: num(b.high),
  l: num(b.low),
  c: num(b.close),
  v: b.volume ?? null,
  ...(b.finality === 'provisional' ? { provisional: true } : {}),
});
const closesToBars = (rows: [string, number][]): Bar[] => rows.map(([d, c]) => ({ t: dateKey(d), o: c, h: c, l: c, c, v: 1 }));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const toEvent = (e: any): MarketEvent => ({ id: e.id, symbol: e.instrument.symbol, type: 'earnings', date: e.date, timing: e.timing, source: e.provenance?.source ?? 'golden' });

describe('golden: calendar', () => {
  it('session open/close instants match the declared test calendar (DST, early closes)', () => {
    for (const s of calJson.sessions) {
      expect(cal.isTradingDay(dateKey(s.date)), s.date).toBe(true);
      expect(cal.sessionOpen(dateKey(s.date)), `${s.date} open`).toBe(s.openUtcMs);
      expect(cal.sessionClose(dateKey(s.date)), `${s.date} close`).toBe(s.closeUtcMs);
    }
    for (const h of calJson.holidays) expect(cal.isTradingDay(dateKey(h.date))).toBe(false);
  });
});

describe('golden: research-anchor', () => {
  const g = load('research-anchor.json');
  const c = (id: string) => g.cases.find((x: { id: string }) => x.id === id);

  it('GV-RC-01 normalization and pp difference', () => {
    const k = c('GV-RC-01');
    const A = closesToBars(k.series.A.closes);
    const B = closesToBars(k.series.B.closes);
    const cb = commonBase([A, B], dateKey(k.anchor.at), k.policy.maxLookbackSlots);
    expect(cb.ok).toBe(true);
    if (!cb.ok) return;
    expect(isoDate(cb.barT)).toBe(k.expect.resolvedBase.date);
    expect(cb.bases).toEqual([k.expect.resolvedBase.values.A, k.expect.resolvedBase.values.B]);
    expect(cb.shifted).toBe(k.expect.resolvedBase.shiftedFromIntent);
    for (const [d, v] of Object.entries(k.expect.returns.A)) expect(Math.abs(pctChange(valueAt(A, dateKey(d))!, cb.bases[0]) - (v as number))).toBeLessThan(tol);
    for (const [d, v] of Object.entries(k.expect.returns.B)) expect(Math.abs(pctChange(valueAt(B, dateKey(d))!, cb.bases[1]) - (v as number))).toBeLessThan(tol);
    for (const [d, v] of Object.entries(k.expect.differencePp)) {
      const a = pctChange(valueAt(A, dateKey(d))!, cb.bases[0]);
      const b = pctChange(valueAt(B, dateKey(d))!, cb.bases[1]);
      expect(Math.abs(spreadPP(a, b) - (v as number))).toBeLessThan(tol);
    }
  });

  it('GV-RC-01b / GV-RC-02 percent and invalid denominators', () => {
    const k = c('GV-RC-01b');
    expect(Math.abs(pctChange(k.value, k.base) - k.expectPercent)).toBeLessThan(tol);
    for (const x of c('GV-RC-02').cases) expect(pctChange(num(x.value), num(x.base))).toBeNaN();
  });

  it('GV-RC-04 common base: no implicit shift, suggestion never from the future, explicit shift policy', () => {
    const k = c('GV-RC-04');
    const A = closesToBars(k.series.A.closes);
    const B = closesToBars(k.series.B.closes);
    const [v0, v1] = k.variants;
    const none = commonBase([A, B], dateKey(k.anchor.at), v0.policy.maxLookbackSlots);
    expect(none.ok).toBe(false);
    const suggestion = commonBase([A, B], dateKey(k.anchor.at), 10);
    expect(suggestion.ok && isoDate(suggestion.barT)).toBe(v0.expect.suggestion.date);
    expect(suggestion.ok && isoDate(suggestion.barT)).not.toBe(v0.expect.neverSuggest);
    const one = commonBase([A, B], dateKey(k.anchor.at), v1.policy.maxLookbackSlots);
    expect(one.ok).toBe(true);
    if (!one.ok) return;
    expect(isoDate(one.barT)).toBe(v1.expect.resolvedBase.date);
    expect(one.shifted).toBe(true);
    for (const [d, v] of Object.entries(v1.expect.returns.A)) expect(Math.abs(pctChange(valueAt(A, dateKey(d))!, one.bases[0]) - (v as number))).toBeLessThan(tol);
    for (const [d, v] of Object.entries(v1.expect.returns.B)) expect(Math.abs(pctChange(valueAt(B, dateKey(d))!, one.bases[1]) - (v as number))).toBeLessThan(tol);
  });

  it('GV-RC-05 timeframe switch: daily→1h exact; 1h→1day not representable (explained, not applied)', () => {
    const [exact, coarse] = c('GV-RC-05').variants;
    const a1 = makeAnchor(dateKey(exact.anchor.at), '1day', cal);
    expect(a1.instant).toBe(exact.expect.baseCloseAt);
    expect(resolveAnchor(a1, exact.to, cal).ok).toBe(true);
    const a2 = makeAnchor(coarse.anchor.at, '1h', cal);
    expect(resolveAnchor(a2, coarse.to, cal).ok).toBe(false);
  });
});

describe('golden: research-events', () => {
  const g = load('research-events.json');
  const errMap: Record<string, string[]> = {
    timing_unknown: ['unknown-timing'],
    timing_inconsistent: ['unknown-timing'],
    outside_calendar_range: ['outside-calendar'],
  };
  for (const k of g.cases) {
    if (!k.event) continue;
    it(`${k.id} ${k.title}`, () => {
      const ev = toEvent(k.event);
      if (k.dailyCloses) {
        const tr = eventTrajectory(ev, closesToBars(k.dailyCloses), cal, { pre: k.window?.from ?? -1, post: k.window?.to ?? 3 });
        if (k.expect.error === 'base_missing') {
          expect(tr).toMatchObject({ ok: false, reason: 'missing-base' });
          return;
        }
        expect(tr.ok).toBe(true);
        if (!tr.ok) return;
        for (const p of k.expect.points) {
          const got = tr.points.find((x) => x.k === p.k)!;
          expect(isoDate(got.day)).toBe(p.date);
          if (p.value === null) expect(got.pct).toBeNull();
          else expect(Math.abs((got.pct as number) - p.value)).toBeLessThan(tol);
        }
        return;
      }
      const a = alignEvent(ev, cal);
      if (k.expect.error) {
        expect(a.ok).toBe(false);
        if (!a.ok) expect(errMap[k.expect.error]).toContain(a.reason);
        return;
      }
      expect(a.ok).toBe(true);
      if (!a.ok) return;
      expect(isoDate(a.base)).toBe(k.expect.baseSession);
      expect(isoDate(a.react)).toBe(k.expect.reactingSession);
      if (k.expect.plus1) expect(isoDate(cal.shiftTradingDays(a.react, 1))).toBe(k.expect.plus1);
      if (k.expect.mixedSession !== undefined) expect(Boolean(a.note)).toBe(k.expect.mixedSession);
      for (const [d, v] of Object.entries(k.expect.calendarCheck ?? {})) expect(cal.sessionOpen(dateKey(d))).toBe((v as { openUtcMs: number }).openUtcMs);
    });
  }
  it('GV-EV-08 outside calendar range', () => {
    const k = g.cases.find((x: { id: string }) => x.id === 'GV-EV-08');
    const a = alignEvent(toEvent(k.cases[0].event), cal);
    expect(a).toMatchObject({ ok: false, reason: 'outside-calendar' });
  });
});

describe('golden: market-data', () => {
  const g = load('market-data.json');
  const c = (id: string) => g.cases.find((x: { id: string }) => x.id === id);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const run = (k: any) => {
    const s = new SeriesStore(k.seriesKey.instrument.symbol, k.seriesKey.interval);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const outs: any[] = [];
    for (const st of k.steps) {
      if (st.applyHistory) outs.push(s.mergeHistory(st.applyHistory.bars.map(toBar), true));
      else outs.push(s.applyObservation({ symbol: 'X', price: st.applyObservation.price, time: st.applyObservation.observedAt, dayVolume: st.applyObservation.dayVolume }, cal));
    }
    return { s, outs };
  };

  it('GV-MD-01 duplicate history is idempotent', () => {
    const k = c('GV-MD-01');
    const { s, outs } = run(k);
    expect(s.length).toBe(k.expect.barCount);
    expect(outs[1]).toMatchObject({ added: k.expect.lastMergeResult.inserted, replaced: k.expect.lastMergeResult.replaced, unchanged: k.expect.lastMergeResult.unchanged });
  });

  it('GV-MD-02 final replaces provisional; later tick does not mutate final', () => {
    const k = c('GV-MD-02');
    const { s, outs } = run(k);
    expect(s.bars).toEqual(k.expect.bars.map(toBar));
    expect(outs[0].kind).toBe('new-bar');
    expect(outs[2].kind).toBe('stale-official');
  });

  it('GV-MD-03 late / duplicate / same-timestamp tie-break inside one bucket', () => {
    const k = c('GV-MD-03');
    const { s, outs } = run(k);
    expect(s.bars).toEqual(k.expect.bars.map(toBar));
    expect(outs[3].kind).toBe('duplicate');
  });

  it('GV-MD-04 observation older than the late window does not mutate a final bar', () => {
    const k = c('GV-MD-04');
    const { s, outs } = run(k);
    expect(outs[2].kind).toBe('stale-official');
    expect(s.bars[0]).toMatchObject({ c: k.expect.finalBarUnchanged.close, l: k.expect.finalBarUnchanged.low });
  });

  it('GV-MD-05 calendar gap vs holiday/weekend', () => {
    const k = c('GV-MD-05');
    const { s } = run(k);
    const gaps = findGaps(s.bars, '1day', cal);
    expect(s.length).toBe(k.expect.barCount);
    expect(gaps.map((x) => [isoDate(x.from), isoDate(x.to), x.count])).toEqual(k.expect.gaps.map((x: { fromDate: string; toDate: string; expectedCount: number }) => [x.fromDate, x.toDate, x.expectedCount]));
  });

  it('GV-MD-06 invalid bars are rejected (series-key mismatch: not modelled yet)', () => {
    const k = c('GV-MD-06');
    for (const x of k.cases.filter((y: { bar?: unknown }) => y.bar)) {
      const s = new SeriesStore('X', '1day');
      expect(s.mergeHistory([toBar(x.bar)]).rejected).toBe(1);
    }
  });
});

describe('golden: charting (slot model → logical index model)', () => {
  const g = load('charting.json');
  // golden position p (slot i occupies [i, i+1)) = TimeScale.xToIndexFloat(x) + 0.5
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const setup = (k: any) => {
    const ts = new TimeScale({ minBarSpacing: 0.01, maxBarSpacing: 1000 });
    ts.width = k.width ?? 1000;
    ts.barSpacing = ts.width / k.viewport.spanSlots;
    const left = Number(k.viewport.leftKey.slice(1)) + k.viewport.leftFraction;
    ts.rightIndex = left - 1 + ts.width / ts.barSpacing; // left edge position == left
    return ts;
  };
  const leftPos = (ts: TimeScale) => ts.xToIndexFloat(0) + 0.5;

  it('GV-CH-01 zoom keeps the domain point under the cursor', () => {
    const k = g.cases.find((x: { id: string }) => x.id === 'GV-CH-01');
    const ts = setup(k);
    expect(Math.floor(ts.xToIndexFloat(k.cursorPx) + 0.5)).toBe(Number(k.expect.slotUnderCursor.slice(1)));
    ts.zoomAt(k.factor, k.cursorPx);
    expect(ts.barSpacing).toBe(k.expect.barSpacing);
    const exp = Number(k.expect.viewport.leftKey.slice(1)) + k.expect.viewport.leftFraction;
    expect(Math.abs(leftPos(ts) - exp) * ts.barSpacing).toBeLessThan(k.expect.maxErrorPx);
    expect(Math.floor(ts.xToIndexFloat(k.cursorPx) + 0.5)).toBe(Number(k.expect.slotUnderCursor.slice(1)));
  });

  it('GV-CH-02 resize keeps the domain range', () => {
    const k = g.cases.find((x: { id: string }) => x.id === 'GV-CH-02');
    const ts = setup(k);
    ts.resize(k.resizeTo);
    expect(ts.barSpacing).toBe(k.expect.barSpacing);
    expect(leftPos(ts)).toBeCloseTo(Number(k.expect.viewport.leftKey.slice(1)), 9);
    expect(ts.visibleBarCount()).toBeCloseTo(k.expect.viewport.spanSlots, 9);
  });

  it('GV-CH-03 prepend keeps the domain range', () => {
    const k = g.cases.find((x: { id: string }) => x.id === 'GV-CH-03');
    const ts = setup(k);
    ts.shift(k.prependSlots);
    expect(leftPos(ts)).toBeCloseTo(k.expect.leftKeyIndexAfter, 9);
  });
});
