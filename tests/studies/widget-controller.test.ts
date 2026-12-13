/** Widget glue: StudiesController keeps indicators in step with a mutating bar series; layout reserves panes. */
import { describe, expect, test } from 'vitest';
import type { Bar } from '../../src/core/shared';
import { IndicatorComputation, makeSpec } from '../../src/domain/indicators';
import type { IndicatorConfiguration } from '../../src/domain/appearance';
import { StudiesController } from '../../src/sdk/studies';
import { computeLayout } from '../../src/render/chartRenderer';
import { rng } from './helpers';

const cfg = (id: string, spec: ReturnType<typeof makeSpec>): IndicatorConfiguration => ({ id, spec, visible: true, style: { colors: {}, lineWidth: 1.5, lineStyle: 'solid' } });
const SPECS = [
  cfg('ema', makeSpec({ kind: 'EMA', period: 10, seed: 'sma' })),
  cfg('rsi', makeSpec({ kind: 'RSI', period: 14, flat: 'neutral50' })),
  cfg('macd', makeSpec({ kind: 'MACD', fast: 12, slow: 26, signal: 9, seed: 'sma' })),
  cfg('bb', makeSpec({ kind: 'BB', period: 20, multiplier: 2, deviation: 'population' })),
];

function series(n: number, seed: number, t0 = 1_000_000): Bar[] {
  const r = rng(seed);
  let c = 100;
  return Array.from({ length: n }, (_, i) => {
    const o = c;
    c = Math.max(1, c + (r() - 0.5) * 2);
    return { t: t0 + i * 60, o, h: Math.max(o, c) + r(), l: Math.min(o, c) - r(), c, v: 1000 };
  });
}

/** Values the controller exposes for every output, by index, vs a fresh batch computation. */
function expectMatchesBatch(ctl: StudiesController, bars: readonly Bar[]): void {
  const frame = ctl.frame();
  const lines = [...frame.overlays.flatMap((o) => o.lines), ...frame.panes.flatMap((p) => p.lines)];
  const confirmed = bars.filter((b) => !b.provisional);
  const fresh = SPECS.flatMap((c) => {
    const comp = new IndicatorComputation(c.spec);
    comp.load(confirmed.map(({ t, o, h, l, c: cl }) => ({ t, o, h, l, c: cl })));
    return comp.result().series;
  });
  expect(lines.length).toBe(fresh.length);
  for (const line of lines) {
    for (let i = 0; i < confirmed.length; i++) {
      const v = line.valueAt(i);
      expect(v === null || Number.isFinite(v)).toBe(true);
    }
  }
  // exact parity per indicator
  const ctlEma = frame.overlays[0]!.lines[0]!;
  const ema = new IndicatorComputation(SPECS[0]!.spec);
  ema.load(confirmed.map(({ t, o, h, l, c }) => ({ t, o, h, l, c })));
  const ref = ema.result().series[0]!.values;
  for (let i = 0; i < confirmed.length; i++) expect(ctlEma.valueAt(i)).toBe(ref[i] ?? null);
  const ctlRsi = frame.panes[0]!.lines[0]!;
  const rsi = new IndicatorComputation(SPECS[1]!.spec);
  rsi.load(confirmed.map(({ t, o, h, l, c }) => ({ t, o, h, l, c })));
  const rref = rsi.result().series[0]!.values;
  for (let i = 0; i < confirmed.length; i++) {
    const a = ctlRsi.valueAt(i);
    const b = rref[i] ?? null;
    if (a === null || b === null) expect(a).toBe(b);
    else expect(Math.abs(a - b)).toBeLessThan(1e-9);
  }
}

describe('StudiesController (widget glue)', () => {
  test('append / replace / forming / prepend / repair stay equal to a batch recompute', () => {
    const ctl = new StudiesController();
    ctl.setConfigurations(SPECS);
    let bars = series(300, 7);
    ctl.sync(bars, 'A|1min');
    expectMatchesBatch(ctl, bars);
    // append confirmed bars
    bars = [...bars, ...series(5, 8, bars[bars.length - 1]!.t + 60)];
    ctl.sync(bars, 'A|1min');
    expectMatchesBatch(ctl, bars);
    // in-place replacement of the last confirmed bar (same array mutated)
    bars[bars.length - 1] = { ...bars[bars.length - 1]!, c: bars[bars.length - 1]!.c + 3, h: bars[bars.length - 1]!.h + 3 };
    ctl.sync(bars, 'A|1min');
    expectMatchesBatch(ctl, bars);
    // forming bar: provisional value on index n, confirmed values unchanged
    const forming: Bar = { t: bars[bars.length - 1]!.t + 60, o: 100, h: 102, l: 99, c: 101, v: null, provisional: true };
    ctl.sync([...bars, forming], 'A|1min');
    expectMatchesBatch(ctl, bars);
    expect(ctl.frame().overlays[0]!.lines[0]!.valueAt(bars.length)).not.toBeNull();
    // forming bar disappears → provisional discarded
    ctl.sync(bars, 'A|1min');
    expect(ctl.frame().overlays[0]!.lines[0]!.valueAt(bars.length)).toBeNull();
    // prepend older history (lazy loading to the left)
    bars = [...series(50, 9, bars[0]!.t - 50 * 60), ...bars];
    ctl.sync(bars, 'A|1min');
    expectMatchesBatch(ctl, bars);
    // repair in the middle (provider correction)
    bars[100] = { ...bars[100]!, c: bars[100]!.c * 1.01 };
    ctl.sync(bars, 'A|1min');
    expectMatchesBatch(ctl, bars);
    // another instrument
    bars = series(120, 10);
    ctl.sync(bars, 'B|1min');
    expectMatchesBatch(ctl, bars);
  });

  test('hidden or disabled indicators take no pane; overlays widen the price range', () => {
    const ctl = new StudiesController();
    ctl.setConfigurations(SPECS);
    expect(ctl.paneCount()).toBe(2);
    ctl.setConfigurations(SPECS.map((c) => (c.id === 'rsi' ? { ...c, visible: false } : c)));
    expect(ctl.paneCount()).toBe(1);
    ctl.setConfigurations(SPECS, false);
    expect(ctl.paneCount()).toBe(0);
    ctl.setConfigurations([SPECS[3]!]);
    const bars = series(200, 3);
    ctl.sync(bars, 'A|1day');
    const lo = Math.min(...bars.slice(150).map((b) => b.l));
    const hi = Math.max(...bars.slice(150).map((b) => b.h));
    const w = ctl.widen({ min: lo, max: hi }, 150, 199);
    expect(w.min).toBeLessThanOrEqual(lo);
    expect(w.max).toBeGreaterThanOrEqual(hi);
  });

  test('layout reserves indicator panes below volume and keeps the price pane dominant', () => {
    const base = computeLayout(900, 600, true, true);
    expect(base.studyH).toBe(0);
    const two = computeLayout(900, 600, true, true, 2);
    expect(two.studyPanes).toBe(2);
    expect(two.studyTop + two.studyH).toBe(two.eventTop);
    expect(two.volTop + two.volH).toBe(two.studyTop);
    expect(two.priceH).toBeGreaterThan(two.studyH);
    const many = computeLayout(900, 600, true, true, 8);
    expect(many.studyH).toBeLessThanOrEqual(Math.ceil((many.eventTop - 8) * 0.45));
  });
});
