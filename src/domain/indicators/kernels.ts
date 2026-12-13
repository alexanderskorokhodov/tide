/**
 * Indicator kernels: the pure numerical recurrences, one per indicator kind.
 *
 * Contract (identical for every kernel, see docs/indicators.md):
 *  - push(x): consume one *confirmed* finite sample, advance state, return outputs.
 *  - peek(x): outputs as if x were pushed, WITHOUT mutating state. Used for the forming
 *             (provisional) bar: repeated peeks never accumulate (Pine "rollback" semantics).
 *  - snapshot()/restore(): plain-JSON state, used for checkpoints, replace-last and replay.
 *  - State size is O(period) and independent of history length.
 * Outputs use null for "not defined yet" — never 0, never NaN.
 */
import type { BbParams, EmaParams, EmaSeed, IndicatorParameters, MacdParams, RsiParams, SmaParams } from './spec';

export type KernelOutput = (number | null)[];

/** Plain JSON data; never contains functions or class instances. */
export type KernelState = { readonly [key: string]: number | string | null | readonly number[] | KernelState };

export interface Kernel {
  readonly width: number;
  /** Valid samples consumed since construction / last reset. */
  samples(): number;
  /** Samples after which all outputs are stable under the 'fullPeriod' warm-up policy. */
  readonly stableAfter: number;
  push(x: number): KernelOutput;
  peek(x: number): KernelOutput;
  snapshot(): KernelState;
  restore(state: KernelState): void;
  reset(): void;
}

/* ------------------------------------------------------------------ SMA */

/**
 * Rolling sum over a ring buffer: O(1) per push/peek, O(p) memory. To bound floating-point
 * drift of the add/subtract running sum, the sum is recomputed exactly (chronological order)
 * after every p replacements, i.e. O(1) amortized.
 */
export class SmaKernel implements Kernel {
  readonly width = 1;
  readonly stableAfter: number;
  private readonly p: number;
  private buf: number[] = [];
  private head = 0;
  private count = 0;
  private sum = 0;
  private sinceResum = 0;
  private n = 0;

  constructor(params: SmaParams) {
    this.p = params.period;
    this.stableAfter = params.period;
  }

  samples(): number {
    return this.n;
  }

  push(x: number): KernelOutput {
    this.n++;
    if (this.count < this.p) {
      this.buf[this.count] = x;
      this.count++;
      this.sum += x;
    } else {
      const old = this.buf[this.head];
      this.buf[this.head] = x;
      this.head = (this.head + 1) % this.p;
      this.sum += x - old;
      if (++this.sinceResum >= this.p) {
        this.sum = this.exactSum();
        this.sinceResum = 0;
      }
    }
    return [this.count === this.p ? this.sum / this.p : null];
  }

  peek(x: number): KernelOutput {
    if (this.count + 1 < this.p) return [null];
    if (this.count < this.p) return [(this.sum + x) / this.p];
    return [(this.sum - this.buf[this.head] + x) / this.p];
  }

  private exactSum(): number {
    let s = 0;
    for (let i = 0; i < this.p; i++) s += this.buf[(this.head + i) % this.p];
    return s;
  }

  snapshot(): KernelState {
    return { buf: this.buf.slice(), head: this.head, count: this.count, sum: this.sum, sinceResum: this.sinceResum, n: this.n };
  }

  restore(s: KernelState): void {
    this.buf = (s.buf as readonly number[]).slice();
    this.head = s.head as number;
    this.count = s.count as number;
    this.sum = s.sum as number;
    this.sinceResum = s.sinceResum as number;
    this.n = s.n as number;
  }

  reset(): void {
    this.buf = [];
    this.head = 0;
    this.count = 0;
    this.sum = 0;
    this.sinceResum = 0;
    this.n = 0;
  }
}

/* ------------------------------------------------------------------ EMA */

/**
 * EMA_t = alpha * x_t + (1 - alpha) * EMA_{t-1}, alpha = 2 / (p + 1) (or 1/p for Wilder RMA).
 * Seed 'sma': EMA_{p-1} = mean(x_0..x_{p-1}). Seed 'first': EMA_0 = x_0.
 */
export class EmaKernel implements Kernel {
  readonly width = 1;
  readonly stableAfter: number;
  private readonly p: number;
  private readonly alpha: number;
  private readonly seed: EmaSeed;
  private value: number | null = null;
  private seedSum = 0;
  private n = 0;

  constructor(params: EmaParams, alpha?: number) {
    this.p = params.period;
    this.seed = params.seed;
    this.alpha = alpha ?? 2 / (params.period + 1);
    this.stableAfter = params.period;
  }

  samples(): number {
    return this.n;
  }

  current(): number | null {
    return this.value;
  }

  push(x: number): KernelOutput {
    this.n++;
    if (this.value === null) {
      if (this.seed === 'first') this.value = x;
      else {
        this.seedSum += x;
        if (this.n === this.p) this.value = this.seedSum / this.p;
      }
    } else {
      this.value = this.alpha * x + (1 - this.alpha) * this.value;
    }
    return [this.value];
  }

  peek(x: number): KernelOutput {
    if (this.value === null) {
      if (this.seed === 'first') return [x];
      return [this.n + 1 === this.p ? (this.seedSum + x) / this.p : null];
    }
    return [this.alpha * x + (1 - this.alpha) * this.value];
  }

  snapshot(): KernelState {
    return { value: this.value, seedSum: this.seedSum, n: this.n };
  }

  restore(s: KernelState): void {
    this.value = s.value as number | null;
    this.seedSum = s.seedSum as number;
    this.n = s.n as number;
  }

  reset(): void {
    this.value = null;
    this.seedSum = 0;
    this.n = 0;
  }
}

/* ------------------------------------------------------------------ RSI */

/**
 * Wilder RSI. Changes d_t = x_t - x_{t-1}; gain = max(d,0), loss = max(-d,0).
 * Averages seeded with the arithmetic mean of the first p gains/losses (needs p+1 samples),
 * then RMA: avg_t = (1/p) * v_t + (1 - 1/p) * avg_{t-1}. RSI = 100 - 100 / (1 + avgGain/avgLoss).
 * Edge cases: avgLoss = 0 & avgGain > 0 → 100; avgGain = 0 & avgLoss > 0 → 0;
 * both 0 → RsiFlatPolicy (50 by default, explicitly not "100 by accident").
 */
export class RsiKernel implements Kernel {
  readonly width = 1;
  readonly stableAfter: number;
  private readonly p: number;
  private readonly a: number;
  private readonly flat: RsiParams['flat'];
  private prev: number | null = null;
  private changes = 0;
  private sumG = 0;
  private sumL = 0;
  private avgG: number | null = null;
  private avgL = 0;
  private n = 0;

  constructor(params: RsiParams) {
    this.p = params.period;
    this.a = 1 / params.period;
    this.flat = params.flat;
    this.stableAfter = params.period + 1;
  }

  samples(): number {
    return this.n;
  }

  private rsi(g: number, l: number): number | null {
    if (l === 0) {
      if (g === 0) return this.flat === 'neutral50' ? 50 : this.flat === 'max100' ? 100 : null;
      return 100;
    }
    if (g === 0) return 0;
    return 100 - 100 / (1 + g / l);
  }

  push(x: number): KernelOutput {
    this.n++;
    if (this.prev === null) {
      this.prev = x;
      return [null];
    }
    const d = x - this.prev;
    this.prev = x;
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    this.changes++;
    if (this.avgG === null) {
      this.sumG += g;
      this.sumL += l;
      if (this.changes < this.p) return [null];
      this.avgG = this.sumG / this.p;
      this.avgL = this.sumL / this.p;
    } else {
      this.avgG = this.a * g + (1 - this.a) * this.avgG;
      this.avgL = this.a * l + (1 - this.a) * this.avgL;
    }
    return [this.rsi(this.avgG, this.avgL)];
  }

  peek(x: number): KernelOutput {
    if (this.prev === null) return [null];
    const d = x - this.prev;
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    if (this.avgG === null) {
      if (this.changes + 1 < this.p) return [null];
      return [this.rsi((this.sumG + g) / this.p, (this.sumL + l) / this.p)];
    }
    return [this.rsi(this.a * g + (1 - this.a) * this.avgG, this.a * l + (1 - this.a) * this.avgL)];
  }

  snapshot(): KernelState {
    return { prev: this.prev, changes: this.changes, sumG: this.sumG, sumL: this.sumL, avgG: this.avgG, avgL: this.avgL, n: this.n };
  }

  restore(s: KernelState): void {
    this.prev = s.prev as number | null;
    this.changes = s.changes as number;
    this.sumG = s.sumG as number;
    this.sumL = s.sumL as number;
    this.avgG = s.avgG as number | null;
    this.avgL = s.avgL as number;
    this.n = s.n as number;
  }

  reset(): void {
    this.prev = null;
    this.changes = 0;
    this.sumG = 0;
    this.sumL = 0;
    this.avgG = null;
    this.avgL = 0;
    this.n = 0;
  }
}

/* ------------------------------------------------------------------ MACD */

/**
 * MACD = EMA_fast(x) - EMA_slow(x); signal = EMA_signal(MACD); histogram = MACD - signal.
 * Each EMA is seeded independently (same seed policy) on its own input from its first sample:
 * the fast EMA is NOT re-aligned to the slow one (TA-Lib does align; this is a documented difference).
 */
export class MacdKernel implements Kernel {
  readonly width = 3;
  readonly stableAfter: number;
  private readonly fast: EmaKernel;
  private readonly slow: EmaKernel;
  private readonly signal: EmaKernel;

  constructor(params: MacdParams) {
    this.fast = new EmaKernel({ period: params.fast, seed: params.seed });
    this.slow = new EmaKernel({ period: params.slow, seed: params.seed });
    this.signal = new EmaKernel({ period: params.signal, seed: params.seed });
    this.stableAfter = params.slow + params.signal - 1;
  }

  samples(): number {
    return this.slow.samples();
  }

  push(x: number): KernelOutput {
    const f = this.fast.push(x)[0];
    const s = this.slow.push(x)[0];
    if (f === null || s === null) return [null, null, null];
    const m = f - s;
    const sg = this.signal.push(m)[0];
    return [m, sg, sg === null ? null : m - sg];
  }

  peek(x: number): KernelOutput {
    const f = this.fast.peek(x)[0];
    const s = this.slow.peek(x)[0];
    if (f === null || s === null) return [null, null, null];
    const m = f - s;
    const sg = this.signal.peek(m)[0];
    return [m, sg, sg === null ? null : m - sg];
  }

  snapshot(): KernelState {
    return { fast: this.fast.snapshot(), slow: this.slow.snapshot(), signal: this.signal.snapshot() };
  }

  restore(s: KernelState): void {
    this.fast.restore(s.fast as KernelState);
    this.slow.restore(s.slow as KernelState);
    this.signal.restore(s.signal as KernelState);
  }

  reset(): void {
    this.fast.reset();
    this.slow.reset();
    this.signal.reset();
  }
}

/* ------------------------------------------------------------------ Bollinger Bands */

/**
 * middle = mean of last p samples; sd = sqrt(sum((x - mean)^2) / D), D = p (population,
 * default, = Pine ta.stdev biased=true) or p - 1 (sample); upper/lower = middle ± k * sd.
 * Two-pass over the window on every value: O(p) per push/peek, no running-sum drift.
 */
export class BbKernel implements Kernel {
  readonly width = 3;
  readonly stableAfter: number;
  private readonly p: number;
  private readonly k: number;
  private readonly denom: number;
  private buf: number[] = [];
  private head = 0;
  private count = 0;
  private n = 0;

  constructor(params: BbParams) {
    this.p = params.period;
    this.k = params.multiplier;
    this.denom = params.deviation === 'population' ? params.period : params.period - 1;
    this.stableAfter = params.period;
  }

  samples(): number {
    return this.n;
  }

  private bands(at: (i: number) => number): KernelOutput {
    let sum = 0;
    for (let i = 0; i < this.p; i++) sum += at(i);
    const mean = sum / this.p;
    let ss = 0;
    for (let i = 0; i < this.p; i++) {
      const dv = at(i) - mean;
      ss += dv * dv;
    }
    const sd = Math.sqrt(ss / this.denom);
    return [mean, mean + this.k * sd, mean - this.k * sd];
  }

  push(x: number): KernelOutput {
    this.n++;
    if (this.count < this.p) {
      this.buf[this.count] = x;
      this.count++;
    } else {
      this.buf[this.head] = x;
      this.head = (this.head + 1) % this.p;
    }
    if (this.count < this.p) return [null, null, null];
    return this.bands((i) => this.buf[(this.head + i) % this.p]);
  }

  peek(x: number): KernelOutput {
    if (this.count + 1 < this.p) return [null, null, null];
    if (this.count < this.p) return this.bands((i) => (i < this.count ? this.buf[i] : x));
    // Window = the p-1 newest stored samples followed by x.
    return this.bands((i) => (i < this.p - 1 ? this.buf[(this.head + 1 + i) % this.p] : x));
  }

  snapshot(): KernelState {
    return { buf: this.buf.slice(), head: this.head, count: this.count, n: this.n };
  }

  restore(s: KernelState): void {
    this.buf = (s.buf as readonly number[]).slice();
    this.head = s.head as number;
    this.count = s.count as number;
    this.n = s.n as number;
  }

  reset(): void {
    this.buf = [];
    this.head = 0;
    this.count = 0;
    this.n = 0;
  }
}

export function createKernel(params: IndicatorParameters): Kernel {
  switch (params.kind) {
    case 'SMA':
      return new SmaKernel(params);
    case 'EMA':
      return new EmaKernel(params);
    case 'RSI':
      return new RsiKernel(params);
    case 'MACD':
      return new MacdKernel(params);
    case 'BB':
      return new BbKernel(params);
  }
}
