/**
 * Read-only analytics projection (src/sdk/analytics.ts): same numbers as the domain functions,
 * explicit nulls for unknowns, provenance/coverage/precision present, deep-frozen, bounded size.
 * Headless: the projection is built from plain inputs, no DOM, no network.
 */
import { describe, expect, it } from 'vitest';
import { buildAnalytics, type AnalyticsInput } from '../src/sdk/analytics';
import { SessionCalendar, findGaps } from '../src/core/market-data';
import { commonBase, makeAnchor, pctChange } from '../src/core/research';
import { dateKey } from '../src/core/shared';
import { XNYS } from '../src/data/calendars';
import { ianaZone } from '../src/platform/zone';
import type { Bar } from '../src/core/shared';

const cal = new SessionCalendar(XNYS, ianaZone(XNYS.timezone));
const bar = (date: string, c: number, v: number | null = 1000): Bar => ({ t: dateKey(date), o: c - 1, h: c + 1, l: c - 2, c, v });
// 2026-12-03 is a trading day left out on purpose: a missing bar, not a filled one
const A = [bar('2026-11-30', 100), bar('2026-12-01', 102), bar('2026-12-02', 101, null), bar('2026-12-04', 105), bar('2026-12-07', 110)];
const B = [bar('2026-11-30', 50), bar('2026-12-01', 50.5), bar('2026-12-02', 51), bar('2026-12-04', 52), bar('2026-12-07', 49)];

function input(over: Partial<AnalyticsInput> = {}): AnalyticsInput {
  const anchor = makeAnchor(dateKey('2026-12-01'), '1day', cal);
  const cb = commonBase([A, B], dateKey('2026-12-01'));
  if (!cb.ok) throw new Error('fixture');
  return {
    now: 1_800_000_000_000,
    symbol: 'AAA',
    interval: '1day',
    instrument: { symbol: 'AAA', name: 'Test A', exchange: 'XNYS', currency: 'USD', timezone: XNYS.timezone, kind: 'equity' },
    cal,
    capabilities: null,
    status: { transport: 'idle', data: 'history', market: 'closed', asOf: 123, lastUpdateAt: null, reconciledUntil: dateKey('2026-12-07') },
    bars: A,
    earliestReached: false,
    gaps: findGaps(A, '1day', cal),
    repaired: [],
    visible: { from: 1, to: 4 },
    followLive: false,
    anchor,
    anchorState: { ok: true, barT: cb.barT, bases: cb.bases, shifted: cb.shifted },
    compare: [{ symbol: 'BBB', bars: B }],
    openEventId: null,
    ecWindow: { pre: -1, post: 3 },
    comparedEvents: [],
    eventDaily: [],
    eventCal: cal,
    ...over,
  };
}

describe('getAnalytics projection', () => {
  it('uses the domain computations and keeps unknowns null', () => {
    const r = buildAnalytics(input());
    expect(r.schema).toBe('tide.analytics');
    expect(r.series).toMatchObject({ timePrecision: 'trading-date', provenance: { source: 'host' } });
    expect(r.coverage).toMatchObject({ bars: 5, provisionalBars: 0, earliestReached: false, loadedFrom: { iso: '2026-11-30' }, loadedTo: { iso: '2026-12-07' } });
    // the missing trading day is reported as a gap, not filled
    expect(r.coverage.gaps).toEqual([{ from: { t: dateKey('2026-12-03'), iso: '2026-12-03' }, to: { t: dateKey('2026-12-03'), iso: '2026-12-03' }, missingBars: 1, reason: 'missing', repaired: false }]);
    // visible 12-01 … 12-07: volume of 12-02 unknown → summed over known bars only, count reported
    expect(r.range).toMatchObject({ bars: 4, open: 101, close: 110, high: 111, low: 99, volume: 3000, volumeUnknownBars: 1 });
    expect(r.range!.changePct).toBeCloseTo(pctChange(110, 101), 12);
    // comparison against the fixed base (close 12-01), at the primary's last bar
    expect(r.comparison!.anchor).toMatchObject({ status: 'ok', base: { iso: '2026-12-01' } });
    const [a, b] = r.comparison!.series;
    expect(a.changePct).toBeCloseTo(pctChange(110, 102), 12);
    expect(b.changePct).toBeCloseTo(pctChange(49, 50.5), 12);
    expect(r.comparison!.spreads[0].pp).toBeCloseTo(a.changePct! - b.changePct!, 12);
  });

  it('missing comparison value at the evaluation bar is null, never carried forward', () => {
    const r = buildAnalytics(input({ compare: [{ symbol: 'BBB', bars: B.slice(0, 4) }] }));
    expect(r.comparison!.series[1]).toMatchObject({ close: null, changePct: null });
    expect(r.comparison!.spreads[0].pp).toBeNull();
  });

  it('is read-only and small enough for an agent context (no bar arrays)', () => {
    const r = buildAnalytics(input());
    expect(Object.isFrozen(r)).toBe(true);
    expect(Object.isFrozen(r.coverage.gaps[0])).toBe(true);
    expect(() => {
      (r as { symbol?: string }).symbol = 'X';
    }).toThrow();
    const many = Array.from({ length: 5000 }, (_, i) => ({ t: dateKey('2000-01-03') + i * 86_400_000, o: 1, h: 1, l: 1, c: 1, v: 1 }));
    const big = buildAnalytics(input({ bars: many, gaps: findGaps(many, '1day', cal), anchor: null, anchorState: null, compare: [], visible: { from: 0, to: 4999 } }));
    expect(big.coverage.gaps.length).toBeLessThanOrEqual(20);
    expect(JSON.stringify(big).length).toBeLessThan(20_000);
  });
});

describe('getAnalytics: base per series', () => {
  it('reports an as-of base (market closed at the base instant) with its actual bar', () => {
    const base = input();
    const st = { ...base.anchorState!, asOf: [null, dateKey('2026-11-30')], symbols: ['AAA', 'BBB'], bases: [102, 50] };
    const r = buildAnalytics({ ...base, anchorState: st });
    expect(r.comparison!.series[0]).toMatchObject({ baseClose: 102, baseBar: { iso: '2026-12-01' }, baseAsOf: false });
    expect(r.comparison!.series[1]).toMatchObject({ baseClose: 50, baseBar: { iso: '2026-11-30' }, baseAsOf: true });
  });

  it('matches bases by symbol: a comparison still loading gets none, never a neighbour’s', () => {
    const base = input();
    // CCC is in the comparison set but still loading → not in anchorState.symbols
    const st = { ...base.anchorState!, symbols: ['AAA', 'BBB'], asOf: [null, null] };
    const r = buildAnalytics({ ...base, anchorState: st, compare: [{ symbol: 'CCC', bars: B }, { symbol: 'BBB', bars: B }] });
    expect(r.comparison!.series.map((s) => [s.symbol, s.baseClose])).toEqual([
      ['AAA', 102],
      ['CCC', null],
      ['BBB', 50.5],
    ]);
  });
});
