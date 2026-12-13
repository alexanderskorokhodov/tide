/** Streaming semantics: forming bar, replace, history correction, determinism, bounded replay. */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { IndicatorComputation, makeSpec, parseSpec } from '../../src/domain/indicators';
import type { IndicatorSpec, OhlcBar } from '../../src/domain/indicators';
import { assertSeriesClose, readJson, rng } from './helpers';

const golden = readJson('fixtures/golden/streaming.json');
const bar = (t: number, c: number | null): OhlcBar => ({ t, o: c, h: c, l: c, c });
const bars = (xs: (number | null)[]) => xs.map((x, i) => bar(i, x));

for (const sc of golden.scenarios) {
  test(`streaming golden ${sc.id}`, () => {
    const spec = parseSpec(sc.spec);
    assert.ok(spec.ok);
    const c = new IndicatorComputation(spec.value, { checkpointInterval: 16 });
    sc.ops.forEach((op: any, i: number) => {
      const r =
        op.op === 'load' ? c.load(op.bars)
        : op.op === 'append' ? c.appendBar(op.bar)
        : op.op === 'forming' ? c.updateFormingBar(op.bar)
        : op.op === 'replace' ? c.replaceBar(op.bar)
        : c.reconcileHistory(op.bars);
      assert.ok(r.ok, `${sc.id} op ${i} ${op.op}: ${JSON.stringify(!r.ok && r.error)}`);
      const exp = sc.expectedAfterEachOp[i];
      const res = c.result();
      assert.deepEqual(res.times, exp.times, `${sc.id} op ${i} times`);
      for (const s of res.series) assertSeriesClose(s.values, exp.confirmed[s.id], golden.tolerance, `${sc.id} op ${i} ${s.id}`);
      if (exp.provisional === null) assert.equal(res.provisional, null, `${sc.id} op ${i} provisional`);
      else {
        assert.ok(res.provisional);
        assert.equal(res.provisional.t, exp.provisional.t);
        for (const s of res.series) assertSeriesClose([res.provisional.values[s.id]], [exp.provisional.values[s.id]], golden.tolerance, `${sc.id} op ${i} provisional ${s.id}`);
      }
    });
  });
}

test('repeated updates of one forming bar do not accumulate or create bars (SMA/EMA/RSI/MACD/BB)', () => {
  for (const params of [
    { kind: 'SMA', period: 3 },
    { kind: 'EMA', period: 3 },
    { kind: 'RSI', period: 3 },
    { kind: 'MACD', fast: 2, slow: 3, signal: 2 },
    { kind: 'BB', period: 3 },
  ] as const) {
    const c = new IndicatorComputation(makeSpec(params));
    c.load(bars([10, 12, 11, 13, 14]));
    const before = c.result();
    c.updateFormingBar(bar(5, 40));
    const first = c.latest().provisional;
    for (let i = 0; i < 1000; i++) c.updateFormingBar(bar(5, 10 + (i % 37)));
    c.updateFormingBar(bar(5, 40));
    assert.deepEqual(c.latest().provisional, first, `${params.kind}: same input → same provisional after 1000 updates`);
    const after = c.result();
    assert.deepEqual(after.series, before.series, `${params.kind}: confirmed outputs untouched`);
    assert.equal(after.times.length, 5, `${params.kind}: no phantom bars`);
  }
});

test('research vector: SMA(3) confirmed [10,20,30], previews 40,50,40 → 30, 33.33, 30', () => {
  const c = new IndicatorComputation(makeSpec({ kind: 'SMA', period: 3 }));
  c.load(bars([10, 20, 30]));
  const seen = [40, 50, 40].map((x) => (c.updateFormingBar(bar(3, x)), c.latest().provisional!.values.value));
  assertSeriesClose(seen, [30, 100 / 3, 30], { absolute: 1e-12, relative: 0 }, 'previews');
  assert.deepEqual(c.result().series[0].values, [null, null, 20]);
});

test('research vector: EMA(3) SMA seed previews computed from the same confirmed checkpoint → 30, 35, 30', () => {
  const c = new IndicatorComputation(makeSpec({ kind: 'EMA', period: 3, seed: 'sma' }));
  c.load(bars([10, 20, 30]));
  const seen = [40, 50, 40].map((x) => (c.updateFormingBar(bar(3, x)), c.latest().provisional!.values.value));
  assert.deepEqual(seen, [30, 35, 30]);
});

test('appendBar confirms the forming bar; a newer bar supersedes an unconfirmed forming bar and reports it', () => {
  const c = new IndicatorComputation(makeSpec({ kind: 'SMA', period: 2 }));
  c.load(bars([1, 2, 3]));
  c.updateFormingBar(bar(3, 10));
  const r1 = c.appendBar(bar(3, 4));
  assert.ok(r1.ok && !r1.value.droppedProvisional);
  c.updateFormingBar(bar(4, 10));
  const r2 = c.appendBar(bar(5, 6));
  assert.ok(r2.ok && r2.value.droppedProvisional);
  assert.equal(c.latest().provisional, null);
});

test('typed errors instead of silent corruption', () => {
  const c = new IndicatorComputation(makeSpec({ kind: 'SMA', period: 2 }));
  assert.equal((c.load([bar(1, 1), bar(1, 2)]) as any).error.code, 'NON_MONOTONIC_TIME');
  c.load(bars([1, 2, 3]));
  assert.equal((c.appendBar(bar(2, 9)) as any).error.code, 'NOT_AFTER_LAST');
  assert.equal((c.replaceBar(bar(1, 9)) as any).error.code, 'NOT_LAST_BAR');
  assert.equal((c.updateFormingBar(bar(2, 9)) as any).error.code, 'NOT_AFTER_LAST');
  assert.equal((c.reconcileHistory([bar(1, 1), bar(1, 2)]) as any).error.code, 'DUPLICATE_TIME');
  c.updateFormingBar(bar(10, 1));
  assert.equal((c.updateFormingBar(bar(9, 1)) as any).error.code, 'STALE_FORMING_BAR');
  assert.equal((c.appendBar({ t: NaN, o: 1, h: 1, l: 1, c: 1 }) as any).error.code, 'INVALID_TIME');
});

test('replaceBar of the last bar costs one kernel step; reconcile of identical data is a no-op', () => {
  const c = new IndicatorComputation(makeSpec({ kind: 'EMA', period: 5 }));
  c.load(bars(Array.from({ length: 1000 }, (_, i) => 100 + Math.sin(i))));
  const r = c.replaceBar(bar(999, 50));
  assert.ok(r.ok);
  assert.equal(r.value.recomputedBars, 1);
  const same = c.reconcileHistory([bar(500, 100 + Math.sin(500))]);
  assert.ok(same.ok);
  assert.equal(same.value.recomputedBars, 0);
  assert.equal(same.value.changedFrom, null);
});

test('historical correction replays only from the nearest checkpoint (bounded, not full history)', () => {
  const K = 64;
  const c = new IndicatorComputation(makeSpec({ kind: 'SMA', period: 20 }), { checkpointInterval: K });
  const N = 10_000;
  c.load(bars(Array.from({ length: N }, (_, i) => 100 + (i % 17))));
  const r = c.reconcileHistory([bar(N - 10, 1)]);
  assert.ok(r.ok);
  assert.ok(r.value.recomputedBars <= K + 10, `recomputed ${r.value.recomputedBars}`);
  assert.equal(r.value.changedFrom, N - 10);
});

test('retention (maxBars) keeps memory bounded and stays equal to batch on the retained tail for EMA-free kernels', () => {
  const spec = makeSpec({ kind: 'SMA', period: 10 });
  const c = new IndicatorComputation(spec, { checkpointInterval: 32, maxBars: 200 });
  const xs = Array.from({ length: 2000 }, (_, i) => 50 + ((i * 7) % 13));
  for (let i = 0; i < xs.length; i++) c.appendBar(bar(i, xs[i]));
  const st = c.stats();
  assert.ok(st.confirmedBars <= 200 + 32, `kept ${st.confirmedBars}`);
  const ref = new IndicatorComputation(spec);
  ref.load(bars(xs));
  const tail = ref.result().series[0].values.slice(-st.confirmedBars);
  assert.deepEqual(c.result().series[0].values, tail);
  assert.equal((c.reconcileHistory([bar(0, 1)]) as any).error.code, 'OUTSIDE_RETAINED_WINDOW');
});

test('removeBars: recomputes from the earliest removed bar via checkpoint, keeps the forming bar, is atomic', () => {
  const spec = makeSpec({ kind: 'EMA', period: 5, seed: 'sma' });
  const bars = Array.from({ length: 600 }, (_, i) => bar(i * 10, 100 + Math.sin(i / 7) * 5));
  const c = new IndicatorComputation(spec, { checkpointInterval: 64 });
  c.load(bars);
  c.updateFormingBar(bar(6000, 101));
  const r = c.removeBars([5000, 5500]);
  assert.ok(r.ok);
  assert.equal(r.value.kind, 'remove');
  assert.equal(r.value.changedFrom, 5000);
  // bar 5000 is index 500, nearest checkpoint 448, 598 bars remain → 150 replayed (not 598).
  assert.equal(r.value.recomputedBars, 150);
  const ref = new IndicatorComputation(spec);
  ref.load(bars.filter((b) => b.t !== 5000 && b.t !== 5500));
  ref.updateFormingBar(bar(6000, 101));
  assert.deepEqual(c.result(), ref.result());
  const bad = c.removeBars([10, 11]);
  assert.equal(!bad.ok && bad.error.code, 'UNKNOWN_TIME');
  assert.deepEqual(c.result(), ref.result(), 'failed removal changes nothing');
  assert.ok(c.replaceBar(bar(5990, 99)).ok, 'replaceBar works on the new last bar');
});

test('removeBars: removing every bar leaves an empty, reusable computation', () => {
  const c = new IndicatorComputation(makeSpec({ kind: 'SMA', period: 2 }));
  c.load([bar(1, 1), bar(2, 3)]);
  assert.ok(c.removeBars([1, 2]).ok);
  assert.equal(c.result().times.length, 0);
  assert.ok(c.appendBar(bar(5, 2)).ok);
  assert.ok(c.appendBar(bar(6, 4)).ok);
  assert.deepEqual(c.result().series[0].values, [null, 3]);
});

/** Property: any random sequence of commands ends bit-identical to a fresh load of the final confirmed bars. */
test('property: deterministic restoration after random append/forming/replace/reconcile/remove (all kinds, 200 runs)', () => {
  const specs: IndicatorSpec[] = [
    makeSpec({ kind: 'SMA', period: 4 }),
    makeSpec({ kind: 'EMA', period: 4, seed: 'sma' }),
    makeSpec({ kind: 'EMA', period: 4, seed: 'first' }, 'hl2', { warmup: 'fullPeriod' }),
    makeSpec({ kind: 'RSI', period: 3 }),
    makeSpec({ kind: 'MACD', fast: 2, slow: 4, signal: 3 }),
    makeSpec({ kind: 'BB', period: 4, multiplier: 1.5, deviation: 'sample' }),
    makeSpec({ kind: 'SMA', period: 3 }, 'close', { missing: 'reset' }),
  ];
  for (let run = 0; run < 200; run++) {
    const r = rng(run + 1);
    const spec = specs[run % specs.length];
    const c = new IndicatorComputation(spec, { checkpointInterval: 16 });
    const truth = new Map<number, OhlcBar>();
    let t = 0;
    const price = () => (r() < 0.05 ? null : Math.round((50 + r() * 50) * 100) / 100);
    for (let step = 0; step < 150; step++) {
      const u = r();
      if (u < 0.45) {
        t += 1 + (r() < 0.1 ? 3 : 0);
        const b = bar(t, price());
        assert.ok(c.appendBar(b).ok);
        truth.set(t, b);
      } else if (u < 0.75) {
        assert.ok(c.updateFormingBar(bar(t + 1, price())).ok);
      } else if (u < 0.85 && truth.size) {
        const lastT = Math.max(...truth.keys());
        const b = bar(lastT, price());
        assert.ok(c.replaceBar(b).ok);
        truth.set(lastT, b);
      } else if (u < 0.9 && truth.size) {
        const keys = [...truth.keys()];
        const gone = [...new Set([keys[Math.floor(r() * keys.length)], keys[Math.floor(r() * keys.length)]])];
        assert.ok(c.removeBars(gone).ok);
        for (const g of gone) truth.delete(g);
      } else if (truth.size) {
        const keys = [...truth.keys()];
        const fix: OhlcBar[] = [];
        for (let j = 0; j < 1 + Math.floor(r() * 3); j++) {
          const at = r() < 0.7 ? keys[Math.floor(r() * keys.length)] : keys[Math.floor(r() * keys.length)] - 0.5;
          if (fix.some((f) => f.t === at)) continue;
          fix.push(bar(at, price()));
        }
        assert.ok(c.reconcileHistory(fix).ok);
        for (const f of fix) truth.set(f.t, f);
      }
    }
    const ref = new IndicatorComputation(spec);
    ref.load([...truth.values()].sort((a, b) => a.t - b.t));
    assert.deepEqual(c.result().series, ref.result().series, `run ${run} ${spec.params.kind}`);
    assert.deepEqual(c.result().times, ref.result().times);
  }
});

test('spec validation rejects unknown parameters and out-of-range values instead of dropping them', () => {
  const bad = [
    { params: { kind: 'SMA', period: 0 } },
    { params: { kind: 'SMA', period: 2.5 } },
    { params: { kind: 'SMA', period: 20, offset: 3 } },
    { params: { kind: 'EMA', period: 10, seed: 'zero' } },
    { params: { kind: 'MACD', fast: 26, slow: 12, signal: 9 } },
    { params: { kind: 'BB', period: 1, deviation: 'sample' } },
    { params: { kind: 'BB', period: 20, multiplier: -1 } },
    { params: { kind: 'VWAP' } },
    { params: { kind: 'SMA', period: 5 }, source: 'volume' },
    { params: { kind: 'SMA', period: 5 }, policy: { warmup: 'natural', lookahead: true } },
    { specVersion: 2, params: { kind: 'SMA', period: 5 } },
  ];
  for (const b of bad) assert.equal(parseSpec(b).ok, false, JSON.stringify(b));
  const good = parseSpec({ params: { kind: 'MACD' } });
  assert.ok(good.ok);
  assert.deepEqual(good.value.params, { kind: 'MACD', fast: 12, slow: 26, signal: 9, seed: 'sma' });
});
