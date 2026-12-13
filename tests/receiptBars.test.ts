/**
 * Receipt-time second bars (ADR-0015). Every failure criterion of the ADR is a test here.
 * Observations are synthetic test data only (ADR-0011); the stamps mimic the measured stream:
 * whole-minute source stamps, ~1 price per second of receipt time.
 */
import { describe, expect, it } from 'vitest';
import {
  ReceiptSeriesStore,
  SeriesStore,
  SessionCalendar,
  createSeriesStore,
  receiptBucket,
  receiptGaps,
  RECEIPT_GAP_MS,
} from '../src/core/market-data';
import { makeAnchor, resolveAnchor } from '../src/core/normalize';
import { selectTimeTicks, TickWeight } from '../src/core/timeTicks';
import { INTERVALS, RECEIPT_INTERVALS, isReceiptInterval, type Bar, type PriceObservation } from '../src/core/shared';
import { DEFAULT_FRESHNESS } from '../src/application/runtime/historyCache';
import { CRYPTO_24X7, XNYS } from '../src/data/calendars';
import { ianaZone } from '../src/platform/zone';
import { gapsFor, liveOnlyHistory } from '../src/sdk/secondBars';

const cal = new SessionCalendar(CRYPTO_24X7, ianaZone('UTC'));
const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 13, 12, 0, 0); // a whole minute
const obs = (price: number, time = T0): PriceObservation => ({ symbol: 'BTC/USD', price, time });

describe('receipt intervals in the interval model', () => {
  it('are members of Interval, flagged as receipt, with a freshness entry of 0 (never cached)', () => {
    expect(RECEIPT_INTERVALS).toEqual(['1s', '5s', '15s']);
    for (const i of RECEIPT_INTERVALS) {
      expect(INTERVALS).toContain(i);
      expect(isReceiptInterval(i)).toBe(true);
      expect(DEFAULT_FRESHNESS[i]).toBe(0);
    }
    expect(isReceiptInterval('1min')).toBe(false);
  });

  it('createSeriesStore picks the receipt store only for receipt intervals', () => {
    expect(createSeriesStore('X', '5s')).toBeInstanceOf(ReceiptSeriesStore);
    const m = createSeriesStore('X', '1min');
    expect(m).toBeInstanceOf(SeriesStore);
    expect(m).not.toBeInstanceOf(ReceiptSeriesStore);
  });
});

describe('ReceiptSeriesStore: bars keyed by receipt time, never by the source stamp', () => {
  it('spreads one minute stamp over receipt seconds (the source-time classifier would put all into :00)', () => {
    const st = new ReceiptSeriesStore('BTC/USD', '1s');
    const prices = [100, 101, 102, 101.5];
    prices.forEach((p, k) => st.applyObservation(obs(p), cal, T0 + 1_200 + k * 1_000));
    expect(st.bars.map((b) => b.t)).toEqual([T0 + 1_000, T0 + 2_000, T0 + 3_000, T0 + 4_000]);
    for (const b of st.bars) {
      expect(b.t).not.toBe(T0); // never keyed by the stamp
      expect(b.provisional).toBe(true);
      expect(b.v).toBeNull();
    }
    // the classifier-backed store on 1min holds all of them in one bar at the stamp
    const m = new SeriesStore('BTC/USD', '1min');
    prices.forEach((p) => m.applyObservation(obs(p), cal));
    expect(m.bars.length).toBe(1);
  });

  it('forms OHLC within a 5s bucket in arrival order; a repeated (stamp, price) is a real observation', () => {
    const st = new ReceiptSeriesStore('BTC/USD', '5s');
    const seq = [100, 103, 99, 100, 100];
    seq.forEach((p, k) => st.applyObservation(obs(p), cal, T0 + 10_000 + k * 900));
    expect(st.bars).toEqual([{ t: T0 + 10_000, o: 100, h: 103, l: 99, c: 100, v: null, provisional: true }]);
    expect(st.diagnostics().admitted).toBe(5);
    // A, B, A within one stamp: the close returns to A
    const s2 = new ReceiptSeriesStore('BTC/USD', '15s');
    [50, 51, 50].forEach((p, k) => s2.applyObservation(obs(p), cal, T0 + k * 1_000));
    expect(s2.last()!.c).toBe(50);
  });

  it('creates no bar for a silent bucket (no carried-forward close)', () => {
    const st = new ReceiptSeriesStore('BTC/USD', '1s');
    st.applyObservation(obs(100), cal, T0 + 100);
    st.applyObservation(obs(101), cal, T0 + 4_100);
    expect(st.bars.map((b) => b.t)).toEqual([T0, T0 + 4_000]);
  });

  it('clamps a host clock that steps back (monotonic receipt)', () => {
    const st = new ReceiptSeriesStore('BTC/USD', '1s');
    st.applyObservation(obs(100), cal, T0 + 5_500);
    const out = st.applyObservation(obs(101), cal, T0 + 2_000); // clock jumped back
    expect(out.kind).toBe('updated');
    expect(st.bars).toHaveLength(1);
    expect(st.last()!.t).toBe(T0 + 5_000);
    expect(st.last()!.c).toBe(101);
  });

  it('refuses a price stamped before one already accepted (out-of-order)', () => {
    const st = new ReceiptSeriesStore('BTC/USD', '1s');
    st.applyObservation(obs(100, T0 + MIN), cal, T0 + MIN + 2_000);
    const out = st.applyObservation(obs(90, T0), cal, T0 + MIN + 3_000);
    expect(out).toEqual({ kind: 'refused', reason: 'out-of-order' });
    expect(st.bars).toHaveLength(1);
    expect(st.diagnostics().refused['out-of-order']).toBe(1);
  });

  it('freshness: minute stamps tolerate 60 s + maxAge, second stamps only 1 s + maxAge; clock skew is refused', () => {
    const st = new ReceiptSeriesStore('BTC/USD', '1s');
    expect(st.applyObservation(obs(100), cal, T0 + 69_000).kind).toBe('new-bar');
    expect(st.diagnostics().sourceResolutionMs).toBe(MIN);
    const late = new ReceiptSeriesStore('BTC/USD', '1s');
    expect(late.applyObservation(obs(100), cal, T0 + 70_001)).toEqual({ kind: 'refused', reason: 'stale' });
    // a sub-minute stamp switches the observed resolution to 1 s
    const fine = new ReceiptSeriesStore('BTC/USD', '1s');
    expect(fine.applyObservation(obs(100, T0 + 1_000), cal, T0 + 2_000).kind).toBe('new-bar');
    expect(fine.diagnostics().sourceResolutionMs).toBe(1_000);
    expect(fine.applyObservation(obs(100, T0 + 1_000), cal, T0 + 12_001)).toEqual({ kind: 'refused', reason: 'stale' });
    const skew = new ReceiptSeriesStore('BTC/USD', '1s');
    expect(skew.applyObservation(obs(100, T0 + MIN), cal, T0 + 49_999)).toEqual({ kind: 'refused', reason: 'clock-skew' });
    // no receipt time → the stamp is never used as a key
    expect(skew.applyObservation(obs(100), cal)).toEqual({ kind: 'refused', reason: 'clock-skew' });
    expect(skew.bars).toHaveLength(0);
  });

  it('rejects invalid prices and prices outside the regular session', () => {
    const st = new ReceiptSeriesStore('AAPL', '1s');
    const nyse = new SessionCalendar(XNYS, ianaZone(XNYS.timezone));
    const sat = Date.UTC(2026, 11, 12, 15, 0, 0); // Saturday
    expect(st.applyObservation({ symbol: 'AAPL', price: 100, time: sat }, nyse, sat + 1_000).kind).toBe('outside-session');
    expect(st.applyObservation({ symbol: 'AAPL', price: -1, time: T0 }, cal, T0).kind).toBe('outside-session');
    expect(st.length).toBe(0);
  });

  it('refuses history, reconciliation and host candles: nothing is merged as official', () => {
    const st = new ReceiptSeriesStore('BTC/USD', '1s');
    st.applyObservation(obs(100), cal, T0 + 100);
    const bar: Bar = { t: T0 + 1_000, o: 1, h: 1, l: 1, c: 1, v: 10 };
    const r = st.mergeHistory([bar], true);
    expect(r).toMatchObject({ added: 0, replaced: 0, deferred: 1 });
    st.upsertBar({ ...bar, t: T0 }, true);
    expect(st.bars).toEqual([{ t: T0, o: 100, h: 100, l: 100, c: 100, v: null, provisional: true }]);
    expect(st.earliestReached).toBe(true);
    st.clear();
    expect(st.earliestReached).toBe(true);
    expect(st.length).toBe(0);
  });

  it('stays bounded: never more than 1.25 × capacity bars, evictions counted', () => {
    // stamps move with the minute, as on the live stream, so every price stays fresh
    const big = new ReceiptSeriesStore('BTC/USD', '1s', { capacity: 100 });
    let peak = 0;
    for (let k = 0; k < 2_000; k++) {
      const r = T0 + k * 1_000;
      big.applyObservation(obs(100, r - (r % MIN)), cal, r);
      peak = Math.max(peak, big.length);
    }
    expect(peak).toBeLessThanOrEqual(125);
    expect(big.length).toBeGreaterThanOrEqual(100);
    const d = big.diagnostics();
    expect(d.admitted).toBe(2_000);
    expect(d.evicted + big.length).toBe(2_000);
    expect(big.bars[big.length - 1].t).toBe(T0 + 1_999_000);
  });
});

describe('gaps, anchors, ticks and the SDK glue', () => {
  it('only a silence longer than 15 s is a gap on receipt intervals', () => {
    const bars = [T0, T0 + 1_000, T0 + 4_000, T0 + 4_000 + 1_000 + RECEIPT_GAP_MS].map((t) => ({ t, o: 1, h: 1, l: 1, c: 1, v: null }));
    const g = receiptGaps(bars, '1s');
    expect(g).toEqual([{ from: T0 + 5_000, to: T0 + 4_000 + RECEIPT_GAP_MS, count: 15, reason: 'missing' }]);
    expect(gapsFor(bars, '1s', cal)).toEqual(g);
  });

  it('a source-time anchor never resolves on a receipt interval, and the reverse', () => {
    const src = makeAnchor(T0, '1min', cal);
    const onSec = resolveAnchor(src, '1s', cal);
    expect(onSec).toMatchObject({ ok: false, code: 'clock-mismatch-receipt' });
    const rec = makeAnchor(T0 + 3_000, '1s', cal);
    expect(resolveAnchor(rec, '1min', cal)).toMatchObject({ ok: false, code: 'clock-mismatch-source' });
    // the same receipt clock: a 1s base resolves on 1s and lands on the 5s bar that closes then
    expect(resolveAnchor(rec, '1s', cal)).toEqual({ ok: true, barT: T0 + 3_000 });
    expect(resolveAnchor(makeAnchor(T0 + 5_000, '5s', cal), '1s', cal)).toEqual({ ok: true, barT: T0 + 9_000 });
  });

  it('second-level ticks sit below Minute and leave minute bars unchanged', () => {
    const zone = ianaZone('UTC');
    const secs = [0, 1, 5, 15, 16].map((s) => ({ t: T0 + s * 1_000, o: 1, h: 1, l: 1, c: 1, v: null }));
    const ticks = selectTimeTicks(secs, 0, secs.length - 1, '1s', zone, (i) => i * 100, 10);
    expect(ticks.map((t) => t.weight)).toEqual([TickWeight.Year, TickWeight.Second, TickWeight.FiveSec, TickWeight.FifteenSec, TickWeight.Second]);
    const mins = [0, 1, 5].map((m) => ({ t: T0 + m * MIN, o: 1, h: 1, l: 1, c: 1, v: null }));
    const mt = selectTimeTicks(mins, 1, 2, '1min', zone, (i) => i * 100, 10);
    expect(mt.map((t) => t.weight)).toEqual([TickWeight.Minute, TickWeight.FiveMin]);
  });

  it('the history request for a receipt interval is answered locally with an empty final page', () => {
    expect(liveOnlyHistory(123)).toEqual({ bars: [], earliestReached: true, fetchedAt: 123, asOf: 123, provenance: 'host' });
  });

  it('receiptBucket aligns to wall-clock steps', () => {
    expect(receiptBucket(T0 + 14_999, '15s')).toBe(T0);
    expect(receiptBucket(T0 + 15_000, '15s')).toBe(T0 + 15_000);
  });
});
