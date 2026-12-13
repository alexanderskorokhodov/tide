/**
 * External conformance: native indicators vs values computed by Twelve Data (the hackathon data
 * provider). Offline: reads every fixtures/external/twelvedata-*.json (AAPL 1day, EUR/USD 1day,
 * BTC/USD 1h — three asset classes, two intervals), produced by scripts/fetch-twelvedata-sample.ts
 * with the public demo key.
 *
 * Tolerance (derived, not tuned): Twelve Data computes from more precise prices than it returns
 * (e.g. EUR/USD closes come rounded to 5 decimals). So each native value is recomputed on PERTURBED
 * inputs — every close shifted uniformly within ±half its last returned digit (seeded RNG, 200
 * draws) — and the Twelve Data value must lie inside that envelope widened by 25 % plus Twelve
 * Data's own output rounding (1.5·10^-d). Alternatives the tests reject (EMA seed 'first', sample
 * deviation) fall far outside it.
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { IndicatorComputation, parseSpec, type OhlcBar } from '../../src/domain/indicators';
import { ok, err } from '../../src/domain/shared';

function calculateIndicator(spec: unknown, bars: readonly OhlcBar[]) {
  const s = parseSpec(spec);
  if (!s.ok) return s;
  const c = new IndicatorComputation(s.value);
  const r = c.load(bars);
  return r.ok ? ok(c.result()) : err([r.error]);
}

type Row = [string, ...number[]];
interface Fixture {
  symbol: string;
  interval: string;
  bars: { recent: Row[]; inception: Row[] };
  indicators: Record<string, { fields: string[]; spec: Record<string, unknown>; recent: Row[]; inception: Row[] }>;
}
const DIR = new URL('../fixtures/studies/external/', import.meta.url);
const FIXTURES: Fixture[] = readdirSync(DIR)
  .filter((f) => /^twelvedata-.*\.json$/.test(f))
  .sort()
  .map((f) => JSON.parse(readFileSync(new URL(f, DIR), 'utf8')) as Fixture);

function decimals(v: number): number {
  const s = String(v);
  if (s.includes('e')) return 12;
  const dot = s.indexOf('.');
  return dot < 0 ? 0 : s.length - dot - 1;
}

function compute(spec: Record<string, unknown>, rows: Row[], shift?: (i: number) => number) {
  const bars: OhlcBar[] = rows.map((r, i) => {
    const c = r[4]! + (shift ? shift(i) : 0);
    return { t: i, o: r[1]!, h: Math.max(r[2]!, c), l: Math.min(r[3]!, c), c };
  });
  const r = calculateIndicator({ specVersion: 1, params: spec, source: 'close' }, bars);
  assert.ok(r.ok, 'spec must be valid');
  return { dates: rows.map((x) => x[0]), series: r.value.series.map((s) => s.values) };
}

/** Min/max of every output over 200 input perturbations within the returned price precision. */
const envelopes = new Map<string, { lo: (number | null)[][]; hi: (number | null)[][] }>();
function envelope(key: string, spec: Record<string, unknown>, rows: Row[]) {
  const cached = envelopes.get(key);
  if (cached) return cached;
  const half = rows.map((r) => 0.5 * 10 ** -decimals(r[4]!));
  let seed = 12345;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  let lo: (number | null)[][] | null = null;
  let hi: (number | null)[][] | null = null;
  for (let n = 0; n < 200; n++) {
    const { series } = compute(spec, rows, (i) => (2 * rnd() - 1) * half[i]!);
    if (!lo || !hi) {
      lo = series.map((s) => s.slice());
      hi = series.map((s) => s.slice());
      continue;
    }
    series.forEach((s, k) => s.forEach((v, i) => {
      if (v === null) return;
      lo![k]![i] = Math.min(lo![k]![i] ?? v, v);
      hi![k]![i] = Math.max(hi![k]![i] ?? v, v);
    }));
  }
  const e = { lo: lo!, hi: hi! };
  envelopes.set(key, e);
  return e;
}

/** Compares rows (by date) from index `from` on. Throws on the first value outside tolerance. */
function compare(fx: Fixture, id: string, window: 'recent' | 'inception', from = 0, outputs?: number[], spec?: Record<string, unknown>, minCompared = 50): void {
  const ind = fx.indicators[id]!;
  const useSpec = spec ?? ind.spec;
  const rows = fx.bars[window];
  const { dates, series } = compute(useSpec, rows);
  const env = envelope(`${fx.symbol}|${fx.interval}|${window}|${JSON.stringify(useSpec)}`, useSpec, rows);
  let compared = 0;
  for (const row of ind[window]) {
    const i = dates.indexOf(row[0]);
    if (i < 0 || i < from) continue;
    for (const k of outputs ?? ind.fields.map((_, j) => j)) {
      const theirs = row[k + 1] as number;
      const mine = series[k]![i];
      assert.notEqual(mine, null, `${fx.symbol} ${id} ${row[0]} ${ind.fields[k]}: native has no value, Twelve Data has ${theirs}`);
      const lo = env.lo[k]![i]!;
      const hi = env.hi[k]![i]!;
      const margin = 1.5 * 10 ** -decimals(theirs) + 0.25 * (hi - lo) + 1e-12 * Math.abs(theirs);
      assert.ok(theirs >= lo - margin && theirs <= hi + margin, `${fx.symbol} ${id} ${row[0]} ${ind.fields[k]}: Twelve Data ${theirs} outside [${lo}, ${hi}] ± ${margin} (native ${mine})`);
      compared++;
    }
  }
  assert.ok(compared >= minCompared, `${fx.symbol} ${id}/${window}: compared only ${compared} values`);
}

const firstNonZero = (rows: Row[], k = 0) => rows.findIndex((r) => r[k + 1] !== 0);

test('fixtures cover several asset classes and intervals', () => {
  assert.ok(FIXTURES.length >= 3);
  assert.ok(new Set(FIXTURES.map((f) => f.interval)).size >= 2);
});

for (const fx of FIXTURES) {
  test(`${fx.symbol} ${fx.interval}: Twelve Data, recent window: SMA, EMA, RSI, MACD, BB match within rounding`, () => {
    for (const id of ['SMA20', 'EMA20', 'RSI14', 'MACD', 'BB20']) compare(fx, id, 'recent');
  });

  test(`${fx.symbol} ${fx.interval}: Twelve Data uses population deviation for Bollinger Bands (sample deviation does not match)`, () => {
    assert.throws(() => compare(fx, 'BB20', 'recent', 0, undefined, { kind: 'BB', period: 20, multiplier: 2, deviation: 'sample' }));
  });

  test(`${fx.symbol} ${fx.interval}: Twelve Data EMA is SMA-seeded: native seed=sma matches from the very first defined bar`, () => {
    const ind = fx.indicators.EMA20!;
    const first = firstNonZero(ind.inception);
    assert.equal(first, 19, 'Twelve Data emits 0 placeholders for the first period-1 bars');
    const { series } = compute(ind.spec, fx.bars.inception);
    assert.equal(series[0]!.findIndex((v) => v !== null), first);
    compare(fx, 'EMA20', 'inception', first);
    assert.throws(() => compare(fx, 'EMA20', 'inception', first, undefined, { kind: 'EMA', period: 20, seed: 'first' }), 'seed=first must NOT match Twelve Data');
  });

  test(`${fx.symbol} ${fx.interval}: Twelve Data RSI is Wilder with SMA seed: matches from the first defined bar`, () => {
    const ind = fx.indicators.RSI14!;
    const first = firstNonZero(ind.inception);
    assert.equal(first, 14);
    const { series } = compute(ind.spec, fx.bars.inception);
    assert.equal(series[0]!.findIndex((v) => v !== null), first);
    compare(fx, 'RSI14', 'inception', first);
  });

  test(`${fx.symbol} ${fx.interval}: Twelve Data SMA and BB match from the first defined bar`, () => {
    for (const id of ['SMA20', 'BB20']) {
      const first = firstNonZero(fx.indicators[id]!.inception);
      assert.equal(first, 19);
      compare(fx, id, 'inception', first);
    }
  });

  test(`${fx.symbol} ${fx.interval}: Twelve Data MACD: line matches from its first value; signal warm-up differs (documented), converges geometrically (within rounding from bar 95)`, () => {
    const ind = fx.indicators.MACD!;
    const first = firstNonZero(ind.inception);
    assert.equal(first, 32, 'Twelve Data hides MACD until bar slow+signal-3');
    compare(fx, 'MACD', 'inception', first, [0]);
    assert.throws(() => compare(fx, 'MACD', 'inception', 33, [1]), 'signal warm-up is known to differ');
    compare(fx, 'MACD', 'inception', 95, [1, 2], undefined, 20);
    // The recent window (long after warm-up) matches fully: see the first test.
  });
}
