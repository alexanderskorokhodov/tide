import { describe, expect, it } from 'vitest';
import { SessionCalendar } from '../src/core/calendar';
import { XNYS } from '../src/data/calendars';
import { ianaZone } from '../src/platform/zone';
import { bucketOf, closeInstant, findGaps, aggregate, nextBucket } from '../src/core/timeframes';
import { SeriesStore } from '../src/core/series';
import { commonBase, makeAnchor, pctChange, resolveAnchor, spreadPP, valueAt } from '../src/core/normalize';
import { TimeScale } from '../src/core/timeScale';
import { dateKey, isoDate, MINUTE } from '../src/core/time';
import type { Bar } from '../src/core/types';

const cal = new SessionCalendar(XNYS, ianaZone(XNYS.timezone));
const d = dateKey;
const bar = (t: number, c: number, v: number | null = 1000): Bar => ({ t, o: c, h: c, l: c, c, v });

describe('calendar & timeframes', () => {
  it('session boundaries follow America/New_York incl. DST end 2026-11-01', () => {
    expect(new Date(cal.sessionOpen(d('2026-10-30'))).toISOString()).toBe('2026-10-30T13:30:00.000Z');
    expect(new Date(cal.sessionOpen(d('2026-11-02'))).toISOString()).toBe('2026-11-02T14:30:00.000Z');
    expect(new Date(cal.sessionClose(d('2026-11-27'))).toISOString()).toBe('2026-11-27T18:00:00.000Z'); // early close 13:00
  });

  it('buckets instants into interval bars aligned to the session open', () => {
    const open = cal.sessionOpen(d('2026-12-08'));
    expect(bucketOf(open + 7 * MINUTE + 5000, '5min', cal)).toBe(open + 5 * MINUTE);
    expect(bucketOf(open + 95 * MINUTE, '1h', cal)).toBe(open + 60 * MINUTE);
    expect(bucketOf(open + 95 * MINUTE, '1day', cal)).toBe(d('2026-12-08'));
    expect(bucketOf(open - 1, '1min', cal)).toBeNull(); // pre-market not in regular session
  });

  it('last 1h bar of a session closes at the session close (half hour bar)', () => {
    const open = cal.sessionOpen(d('2026-12-08'));
    const last = open + 6 * 60 * MINUTE; // 15:30
    expect(closeInstant(last, '1h', cal)).toBe(cal.sessionClose(d('2026-12-08')));
    expect(nextBucket(last, '1h', cal)).toBe(cal.sessionOpen(d('2026-12-09')));
  });

  it('gaps: missing trading day is explicit; weekends and holidays are not gaps', () => {
    const bars = ['2026-11-24', '2026-11-25', '2026-11-27', '2026-12-01'].map((s) => bar(d(s), 50));
    const gaps = findGaps(bars, '1day', cal);
    expect(gaps).toHaveLength(1);
    expect(isoDate(gaps[0].from)).toBe('2026-11-30');
    expect(gaps[0].count).toBe(1);
  });

  it('aggregation keeps first open / max high / min low / last close; unknown volume stays unknown', () => {
    const open = cal.sessionOpen(d('2026-12-08'));
    const mins: Bar[] = [
      { t: open, o: 10, h: 11, l: 9, c: 10.5, v: 100 },
      { t: open + MINUTE, o: 10.5, h: 12, l: 10, c: 11, v: 200 },
      { t: open + 2 * MINUTE, o: 11, h: 11.5, l: 8, c: 9, v: null },
    ];
    const [b] = aggregate(mins, '1min', '5min', cal);
    expect(b).toMatchObject({ t: open, o: 10, h: 12, l: 8, c: 9, v: null });
  });
});

describe('SeriesStore update rules', () => {
  const open = cal.sessionOpen(d('2026-12-08'));
  it('re-delivered history does not create duplicate bars', () => {
    const s = new SeriesStore('X', '1day');
    const h = ['2026-12-07', '2026-12-08', '2026-12-09'].map((x, i) => bar(d(x), 100 + i));
    s.mergeHistory(h);
    const r = s.mergeHistory(h);
    expect(s.length).toBe(3);
    expect(r).toMatchObject({ added: 0, unchanged: 3 });
  });

  it('duplicate observations are ignored; late observation does not move close backward', () => {
    const s = new SeriesStore('X', '1min');
    s.applyObservation({ symbol: 'X', price: 100, time: open + 1000 }, cal);
    s.applyObservation({ symbol: 'X', price: 101, time: open + 5000 }, cal);
    expect(s.applyObservation({ symbol: 'X', price: 101, time: open + 5000 }, cal).kind).toBe('duplicate');
    const late = s.applyObservation({ symbol: 'X', price: 99, time: open + 3000 }, cal);
    expect(late.kind).toBe('late-extended');
    expect(s.length).toBe(1);
    expect(s.bars[0]).toMatchObject({ o: 100, h: 101, l: 99, c: 101, v: null, provisional: true });
  });

  it('official history replaces a provisional bar; later ticks for it request reconciliation', () => {
    const s = new SeriesStore('X', '1min');
    s.applyObservation({ symbol: 'X', price: 100, time: open + 1000 }, cal);
    s.mergeHistory([{ t: open, o: 100.1, h: 100.5, l: 99.9, c: 100.2, v: 1200 }]);
    expect(s.bars[0].provisional).toBeUndefined();
    const out = s.applyObservation({ symbol: 'X', price: 150, time: open + 30000 }, cal);
    expect(out.kind).toBe('stale-official');
    expect(s.bars[0].c).toBe(100.2);
  });

  it('provisional data never downgrades an official bar', () => {
    const s = new SeriesStore('X', '1day');
    s.mergeHistory([bar(d('2026-12-08'), 110)]);
    s.mergeHistory([{ ...bar(d('2026-12-08'), 120), provisional: true }], false);
    expect(s.bars[0].c).toBe(110);
  });

  it('a jump over expected buckets is reported as a stream gap', () => {
    const s = new SeriesStore('X', '1min');
    s.applyObservation({ symbol: 'X', price: 100, time: open + 1000 }, cal);
    const out = s.applyObservation({ symbol: 'X', price: 101, time: open + 5 * MINUTE + 1000 }, cal);
    expect(out).toMatchObject({ kind: 'new-bar', streamGapFrom: open + MINUTE });
  });

  it('rejects invalid bars (h<max(o,c), NaN, non-positive price, negative volume)', () => {
    const s = new SeriesStore('X', '1day');
    const r = s.mergeHistory([
      { t: d('2026-12-07'), o: 100, h: 99, l: 98, c: 100, v: 1 },
      { t: d('2026-12-08'), o: 100, h: 101, l: 98, c: NaN, v: 1 },
      { t: d('2026-12-09'), o: 0, h: 1, l: 0, c: 1, v: 1 },
      { t: d('2026-12-10'), o: 100, h: 101, l: 98, c: 100, v: -1 },
    ]);
    expect(r.rejected).toBe(4);
    expect(s.length).toBe(0);
  });
});

describe('Fixed anchor normalization (precomputed)', () => {
  const A = [['2026-12-04', 95], ['2026-12-07', 100], ['2026-12-08', 110], ['2026-12-09', 99], ['2026-12-10', 104.5]].map(([x, c]) => bar(d(x as string), c as number));
  const B = [['2026-12-04', 40], ['2026-12-07', 50], ['2026-12-08', 51], ['2026-12-09', 55], ['2026-12-10', 49]].map(([x, c]) => bar(d(x as string), c as number));

  it('returns and percentage-point difference from a common anchor', () => {
    const cb = commonBase([A, B], d('2026-12-07'));
    expect(cb).toMatchObject({ ok: true, barT: d('2026-12-07'), bases: [100, 50], shifted: false });
    if (!cb.ok) return;
    const rA = (x: string) => pctChange(valueAt(A, d(x))!, cb.bases[0]);
    const rB = (x: string) => pctChange(valueAt(B, d(x))!, cb.bases[1]);
    expect(rA('2026-12-08')).toBeCloseTo(10, 12);
    expect(rA('2026-12-09')).toBeCloseTo(-1, 12);
    expect(rA('2026-12-10')).toBeCloseTo(4.5, 12);
    expect(rB('2026-12-09')).toBeCloseTo(10, 12);
    expect(spreadPP(rA('2026-12-09'), rB('2026-12-09'))).toBeCloseTo(-11, 12);
    expect(spreadPP(rA('2026-12-10'), rB('2026-12-10'))).toBeCloseTo(6.5, 12);
  });

  it('invalid denominators produce NaN, never a number', () => {
    expect(pctChange(10, 0)).toBeNaN();
    expect(pctChange(10, -5)).toBeNaN();
    expect(pctChange(10, NaN)).toBeNaN();
    expect(pctChange(Infinity, 10)).toBeNaN();
    expect(pctChange(84, 80)).toBeCloseTo(5, 12);
  });

  it('never takes the base from the future; no implicit shift by default', () => {
    const B2 = B.filter((b) => b.t !== d('2026-12-07'));
    const none = commonBase([A, B2], d('2026-12-07'));
    expect(none.ok).toBe(false);
    const shifted = commonBase([A, B2], d('2026-12-07'), 1);
    expect(shifted).toMatchObject({ ok: true, barT: d('2026-12-04'), bases: [95, 40], shifted: true });
  });

  it('anchor is invariant under zoom, pan, resize and prepend (stored as an instant, not an index)', () => {
    const anchor = makeAnchor(d('2026-12-07'), '1day', cal);
    const ts = new TimeScale();
    ts.width = 800;
    ts.setVisibleIndices(0, 4);
    const before = commonBase([A, B], resolveAnchor(anchor, '1day', cal).ok ? d('2026-12-07') : 0);
    ts.zoomAt(2.5, 300);
    ts.pan(-120);
    ts.resize(390);
    ts.shift(20);
    const r = resolveAnchor(anchor, '1day', cal);
    expect(r).toEqual({ ok: true, barT: d('2026-12-07') });
    expect(commonBase([A, B], d('2026-12-07'))).toEqual(before);
  });

  it('timeframe switch: daily anchor is representable on 1h; an intraday anchor is not on 1day', () => {
    const daily = makeAnchor(d('2026-12-08'), '1day', cal);
    const r1 = resolveAnchor(daily, '1h', cal);
    expect(r1.ok).toBe(true);
    expect(daily.instant).toBe(Date.parse('2026-12-08T21:00:00Z'));
    if (r1.ok) expect(new Date(r1.barT).toISOString()).toBe('2026-12-08T20:30:00.000Z');
    const hourly = makeAnchor(Date.parse('2026-12-08T16:30:00Z'), '1h', cal);
    expect(resolveAnchor(hourly, '1day', cal).ok).toBe(false);
    // 5-minute anchor closing 10:40 is not on the 15-minute grid, but is on 1-minute
    const m5 = makeAnchor(cal.sessionOpen(d('2026-12-08')) + 65 * MINUTE, '5min', cal);
    expect(resolveAnchor(m5, '15min', cal).ok).toBe(false);
    expect(resolveAnchor(m5, '1min', cal).ok).toBe(true);
  });
});

describe('TimeScale', () => {
  it('zoom keeps the bar under the cursor at the same pixel', () => {
    const ts = new TimeScale();
    ts.width = 1000;
    ts.barSpacing = 20;
    ts.rightIndex = 99;
    const before = ts.xToIndexFloat(510);
    ts.zoomAt(2, 510);
    expect(ts.barSpacing).toBe(40);
    expect(ts.xToIndexFloat(510)).toBeCloseTo(before, 9);
    expect(ts.xToIndexFloat(0) + 0.5).toBeCloseTo(62.75, 9);
  });

  it('resize keeps the visible index range; prepend keeps bars under pixels', () => {
    const ts = new TimeScale();
    ts.width = 1000;
    ts.barSpacing = 20;
    ts.rightIndex = 99;
    const l = ts.xToIndexFloat(0);
    const r = ts.xToIndexFloat(1000);
    ts.resize(500);
    expect(ts.barSpacing).toBe(10);
    expect(ts.xToIndexFloat(0)).toBeCloseTo(l, 9);
    expect(ts.xToIndexFloat(500)).toBeCloseTo(r, 9);
    ts.shift(20);
    expect(ts.xToIndexFloat(0)).toBeCloseTo(l + 20, 9);
  });
});
