/**
 * IndicatorComputation — the stateful streaming engine for one IndicatorSpec over one series.
 *
 * State model (docs/indicators.md §Streaming, ADR-003):
 *  - confirmed state: kernel state after the last confirmed bar + retained input history,
 *    periodic checkpoints (every K bars) and the state *before* the last confirmed bar;
 *  - provisional state: at most one forming bar, evaluated with kernel.peek() from the
 *    confirmed state on every update. It is never pushed, so repeated updates of the same
 *    forming bar cannot accumulate error or be counted as new bars.
 *
 * Determinism invariant (tested): after ANY sequence of load/append/preview/replace/reconcile,
 * confirmed outputs are bit-identical to a fresh load() of the same confirmed bars, and the
 * provisional output equals the last output of load(confirmed ++ [forming bar]).
 *
 * Bars are identified by `t` (opaque, strictly increasing number — e.g. Tide's bar-open UTC ms
 * or date key). The engine is observation-indexed: it does not know calendars, so a missing time
 * bucket simply has no output. Deduplication / ordering of raw market data belongs to Market Data.
 */
import type { Diagnostic, Result } from '../shared';
import { diag, err, ok } from '../shared';
import type { Kernel, KernelOutput, KernelState } from './kernels';
import { createKernel } from './kernels';
import type { IndicatorSpec, OutputDescriptor, PriceSource } from './spec';
import { INDICATOR_CATALOG, describeSpec } from './spec';

/** Minimal OHLC input. Structurally compatible with Tide's core `Bar` ({t,o,h,l,c,v}). */
export interface OhlcBar {
  readonly t: number;
  readonly o: number | null;
  readonly h: number | null;
  readonly l: number | null;
  readonly c: number | null;
}

/** Selects the price source. Returns null when any needed field is missing or non-finite. */
export function sourceValue(bar: OhlcBar, source: PriceSource): number | null {
  const f = (v: number | null | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const o = f(bar.o);
  const h = f(bar.h);
  const l = f(bar.l);
  const c = f(bar.c);
  switch (source) {
    case 'open':
      return o;
    case 'high':
      return h;
    case 'low':
      return l;
    case 'close':
      return c;
    case 'hl2':
      return h === null || l === null ? null : (h + l) / 2;
    case 'hlc3':
      return h === null || l === null || c === null ? null : (h + l + c) / 3;
    case 'ohlc4':
      return o === null || h === null || l === null || c === null ? null : (o + h + l + c) / 4;
  }
}

/** One output line of an indicator, column-aligned with IndicatorResult.times. */
export interface DerivedSeries {
  readonly id: string;
  readonly label: string;
  readonly unit: OutputDescriptor['unit'];
  readonly values: readonly (number | null)[];
}

export interface ProvisionalPoint {
  readonly t: number;
  /** Keyed by output id. */
  readonly values: Readonly<Record<string, number | null>>;
}

/** Render-ready, immutable result. Contains derived values only — never raw OHLC. */
export interface IndicatorResult {
  readonly spec: IndicatorSpec;
  readonly label: string;
  readonly placement: 'overlay' | 'separate';
  readonly times: readonly number[];
  readonly series: readonly DerivedSeries[];
  readonly provisional: ProvisionalPoint | null;
  /** Time of the first bar where every output is defined, or null. */
  readonly firstCompleteTime: number | null;
}

export interface UpdateReport {
  readonly kind: 'load' | 'append' | 'preview' | 'replace' | 'reconcile' | 'remove' | 'discard';
  /** Earliest bar time whose confirmed output may have changed, or null if none changed. */
  readonly changedFrom: number | null;
  /** Number of confirmed bars re-evaluated by the kernel for this update. */
  readonly recomputedBars: number;
  /** A forming bar was dropped (superseded by a newer bar / confirmed history). */
  readonly droppedProvisional: boolean;
  readonly diagnostics: readonly Diagnostic[];
}

export interface ComputationOptions {
  /** Confirmed bars between checkpoints. Bounds replay cost of a historical correction. Default 256. */
  readonly checkpointInterval?: number;
  /** Max confirmed bars kept (oldest are dropped in checkpoint-sized chunks). Default: unbounded. */
  readonly maxBars?: number;
}

export interface ComputationStats {
  readonly confirmedBars: number;
  readonly retainedFrom: number | null;
  readonly checkpoints: number;
  readonly hasProvisional: boolean;
}

interface Checkpoint {
  /** Absolute index of the first bar NOT yet consumed by `state`. */
  readonly index: number;
  readonly state: KernelState;
}

export class IndicatorComputation {
  readonly spec: IndicatorSpec;
  private readonly kernel: Kernel;
  private readonly outputs: readonly OutputDescriptor[];
  private readonly k: number;
  private readonly maxBars: number;

  /** Absolute index of times[0] (non-zero after retention trimming). */
  private base = 0;
  private times: number[] = [];
  private inputs: (number | null)[] = [];
  private out: (number | null)[][];
  private checkpoints: Checkpoint[] = [];
  private beforeLast: KernelState | null = null;
  private provisional: { t: number; x: number | null; values: KernelOutput } | null = null;

  constructor(spec: IndicatorSpec, options: ComputationOptions = {}) {
    this.spec = spec;
    this.kernel = createKernel(spec.params);
    this.outputs = INDICATOR_CATALOG[spec.params.kind].outputs;
    this.out = this.outputs.map(() => []);
    this.k = Math.max(16, Math.floor(options.checkpointInterval ?? 256));
    this.maxBars = options.maxBars === undefined ? Infinity : Math.max(this.k, Math.floor(options.maxBars));
  }

  /* ----------------------------------------------------------- commands */

  /** Initial history (replaces everything). Bars must be strictly increasing by t. */
  load(bars: readonly OhlcBar[]): Result<UpdateReport, Diagnostic> {
    for (let i = 0; i < bars.length; i++) {
      if (!Number.isFinite(bars[i].t)) return err(diag('error', 'INVALID_TIME', `bar ${i} has a non-finite time`, { path: `bars[${i}].t` }));
      if (i > 0 && !(bars[i].t > bars[i - 1].t)) {
        return err(diag('error', 'NON_MONOTONIC_TIME', `bars must be strictly increasing by t (index ${i}); deduplicate/sort in Market Data first`, { path: `bars[${i}].t` }));
      }
    }
    this.reset();
    for (let i = 0; i < bars.length; i++) {
      this.times.push(bars[i].t);
      this.inputs.push(sourceValue(bars[i], this.spec.source));
    }
    const n = this.replayFrom(0);
    this.trimRetention();
    return ok(this.report('load', bars.length ? bars[0].t : null, n, false));
  }

  /** A new completed bar after the last confirmed one. Confirms (and supersedes) a forming bar. */
  appendBar(bar: OhlcBar): Result<UpdateReport, Diagnostic> {
    if (!Number.isFinite(bar.t)) return err(diag('error', 'INVALID_TIME', 'bar has a non-finite time'));
    const last = this.lastTime();
    if (last !== null && !(bar.t > last)) {
      return err(diag('error', 'NOT_AFTER_LAST', `appendBar requires t > last confirmed (${last}); use replaceBar for the last bar or reconcileHistory for history`));
    }
    const dropped = this.provisional !== null && this.provisional.t !== bar.t;
    this.provisional = null;
    this.times.push(bar.t);
    this.inputs.push(sourceValue(bar, this.spec.source));
    this.step(this.base + this.times.length - 1, true);
    this.trimRetention();
    return ok(this.report('append', bar.t, 1, dropped));
  }

  /**
   * Update of the forming (not yet completed) bar. Evaluated from the confirmed state; may be
   * called any number of times for the same t. A newer t supersedes an older forming bar.
   */
  updateFormingBar(bar: OhlcBar): Result<UpdateReport, Diagnostic> {
    if (!Number.isFinite(bar.t)) return err(diag('error', 'INVALID_TIME', 'bar has a non-finite time'));
    const last = this.lastTime();
    if (last !== null && !(bar.t > last)) {
      return err(diag('error', 'NOT_AFTER_LAST', `forming bar must be after the last confirmed bar (${last}); use replaceBar to correct a confirmed bar`));
    }
    if (this.provisional !== null && bar.t < this.provisional.t) {
      return err(diag('error', 'STALE_FORMING_BAR', `forming bar ${bar.t} is older than the current forming bar ${this.provisional.t}`));
    }
    const dropped = this.provisional !== null && this.provisional.t !== bar.t;
    const x = sourceValue(bar, this.spec.source);
    this.provisional = { t: bar.t, x, values: this.peekValues(x) };
    return ok(this.report('preview', null, 0, dropped));
  }

  /** Replace the LAST confirmed bar (late correction of the most recent observation). O(1) kernel steps. */
  replaceBar(bar: OhlcBar): Result<UpdateReport, Diagnostic> {
    const last = this.lastTime();
    if (last === null || bar.t !== last) {
      return err(diag('error', 'NOT_LAST_BAR', `replaceBar only replaces the last confirmed bar (${String(last)}); use reconcileHistory for older bars`));
    }
    const i = this.times.length - 1;
    const x = sourceValue(bar, this.spec.source);
    if (Object.is(x, this.inputs[i])) return ok(this.report('replace', null, 0, false));
    this.inputs[i] = x;
    if (this.beforeLast === null) {
      // Retention can drop the pre-last snapshot only when there is a single bar; replay instead.
      const n = this.replayFrom(this.base + i);
      return ok(this.report('replace', bar.t, n, false));
    }
    this.kernel.restore(this.beforeLast);
    for (const series of this.out) series.pop();
    this.step(this.base + i, true, false);
    this.refreshProvisional();
    return ok(this.report('replace', bar.t, 1, false));
  }

  /**
   * Corrected / newly repaired historical bars (e.g. REST reconciliation after a gap).
   * Each bar replaces the bar with the same t or is inserted in time order. Only bars from the
   * earliest actual change onward are recomputed, starting from the nearest checkpoint.
   */
  reconcileHistory(bars: readonly OhlcBar[]): Result<UpdateReport, Diagnostic> {
    const seen = new Set<number>();
    let minT = Infinity;
    for (let i = 0; i < bars.length; i++) {
      if (!Number.isFinite(bars[i].t)) return err(diag('error', 'INVALID_TIME', `correction ${i} has a non-finite time`));
      if (seen.has(bars[i].t)) return err(diag('error', 'DUPLICATE_TIME', `correction batch contains t=${bars[i].t} twice`));
      seen.add(bars[i].t);
      if (bars[i].t < minT) minT = bars[i].t;
    }
    if (this.base > 0 && bars.length && minT < this.times[0]) {
      return err(diag('error', 'OUTSIDE_RETAINED_WINDOW', `corrections before the retained window (t < ${this.times[0]}) require load()`));
    }
    const sorted = bars.slice().sort((a, b) => a.t - b.t);
    let firstChanged = -1;
    for (const bar of sorted) {
      const x = sourceValue(bar, this.spec.source);
      const pos = lowerBound(this.times, bar.t);
      if (pos < this.times.length && this.times[pos] === bar.t) {
        if (Object.is(this.inputs[pos], x)) continue;
        this.inputs[pos] = x;
      } else {
        this.times.splice(pos, 0, bar.t);
        this.inputs.splice(pos, 0, x);
        for (const series of this.out) series.splice(pos, 0, null);
      }
      if (firstChanged < 0 || pos < firstChanged) firstChanged = pos;
    }
    let dropped = false;
    if (this.provisional !== null && this.times.length && this.provisional.t <= this.times[this.times.length - 1]) {
      this.provisional = null;
      dropped = true;
    }
    if (firstChanged < 0) return ok(this.report('reconcile', null, 0, dropped));
    const n = this.replayFrom(this.base + firstChanged);
    this.trimRetention();
    return ok(this.report('reconcile', this.times[firstChanged], n, dropped));
  }

  /**
   * Remove confirmed bars by time (e.g. a bar the provider withdrew, or a duplicate Market Data
   * merged away). Atomic: if any time is unknown nothing changes. Recomputes from the earliest
   * removed position, starting at the nearest checkpoint.
   */
  removeBars(times: readonly number[]): Result<UpdateReport, Diagnostic> {
    const positions: number[] = [];
    const seen = new Set<number>();
    for (let i = 0; i < times.length; i++) {
      const t = times[i];
      if (!Number.isFinite(t)) return err(diag('error', 'INVALID_TIME', `removal ${i} has a non-finite time`));
      if (seen.has(t)) return err(diag('error', 'DUPLICATE_TIME', `removal batch contains t=${t} twice`));
      seen.add(t);
      if (this.base > 0 && this.times.length && t < this.times[0]) {
        return err(diag('error', 'OUTSIDE_RETAINED_WINDOW', `removals before the retained window (t < ${this.times[0]}) require load()`));
      }
      const pos = lowerBound(this.times, t);
      if (pos >= this.times.length || this.times[pos] !== t) {
        return err(diag('error', 'UNKNOWN_TIME', `no confirmed bar at t=${t}; nothing was removed`));
      }
      positions.push(pos);
    }
    if (positions.length === 0) return ok(this.report('remove', null, 0, false));
    positions.sort((a, b) => b - a);
    for (const pos of positions) {
      this.times.splice(pos, 1);
      this.inputs.splice(pos, 1);
      for (const series of this.out) series.splice(pos, 1);
    }
    const first = positions[positions.length - 1];
    const n = this.replayFrom(this.base + first);
    return ok(this.report('remove', Math.min(...times), n, false));
  }

  discardProvisional(): UpdateReport {
    const had = this.provisional !== null;
    this.provisional = null;
    return this.report('discard', null, 0, had);
  }

  /* ----------------------------------------------------------- queries */

  result(): IndicatorResult {
    const d = INDICATOR_CATALOG[this.spec.params.kind];
    let firstComplete: number | null = null;
    for (let i = 0; i < this.times.length; i++) {
      if (this.out.every((s) => s[i] !== null)) {
        firstComplete = this.times[i];
        break;
      }
    }
    return {
      spec: this.spec,
      label: describeSpec(this.spec),
      placement: d.placement,
      times: this.times.slice(),
      series: this.outputs.map((o, j) => ({ id: o.id, label: o.label, unit: o.unit, values: this.out[j].slice() })),
      provisional: this.provisional === null ? null : { t: this.provisional.t, values: this.keyed(this.provisional.values) },
      firstCompleteTime: firstComplete,
    };
  }

  /** O(1) view of the newest confirmed point and the forming point — for live rendering. */
  latest(): { confirmed: ProvisionalPoint | null; provisional: ProvisionalPoint | null } {
    const i = this.times.length - 1;
    return {
      confirmed: i < 0 ? null : { t: this.times[i], values: this.keyed(this.out.map((s) => s[i])) },
      provisional: this.provisional === null ? null : { t: this.provisional.t, values: this.keyed(this.provisional.values) },
    };
  }

  stats(): ComputationStats {
    return {
      confirmedBars: this.times.length,
      retainedFrom: this.times.length ? this.times[0] : null,
      checkpoints: this.checkpoints.length,
      hasProvisional: this.provisional !== null,
    };
  }

  /* ----------------------------------------------------------- internals */

  private lastTime(): number | null {
    return this.times.length ? this.times[this.times.length - 1] : null;
  }

  private reset(): void {
    this.kernel.reset();
    this.base = 0;
    this.times = [];
    this.inputs = [];
    this.out = this.outputs.map(() => []);
    this.checkpoints = [];
    this.beforeLast = null;
    this.provisional = null;
  }

  private keyed(values: readonly (number | null)[]): Record<string, number | null> {
    const r: Record<string, number | null> = {};
    this.outputs.forEach((o, j) => (r[o.id] = values[j]));
    return r;
  }

  private nulls(): KernelOutput {
    return this.outputs.map(() => null);
  }

  private masked(values: KernelOutput, samplesAfter: number): KernelOutput {
    if (this.spec.policy.warmup === 'fullPeriod' && samplesAfter < this.kernel.stableAfter) return this.nulls();
    return values;
  }

  private peekValues(x: number | null): KernelOutput {
    if (x === null) return this.nulls();
    return this.masked(this.kernel.peek(x), this.kernel.samples() + 1);
  }

  /**
   * Consume confirmed bar at absolute index `abs` (must be the next bar for the kernel).
   * Saves a checkpoint at multiples of K and, if `isLast`, the pre-bar state for replaceBar.
   */
  private step(abs: number, isLast: boolean, checkpoint = true): void {
    if (checkpoint && abs % this.k === 0 && (this.checkpoints.length === 0 || this.checkpoints[this.checkpoints.length - 1].index < abs)) {
      this.checkpoints.push({ index: abs, state: this.kernel.snapshot() });
    }
    if (isLast) this.beforeLast = this.kernel.snapshot();
    const i = abs - this.base;
    const x = this.inputs[i];
    let values: KernelOutput;
    if (x === null) {
      if (this.spec.policy.missing === 'reset') this.kernel.reset();
      values = this.nulls();
    } else {
      values = this.masked(this.kernel.push(x), this.kernel.samples());
    }
    for (let j = 0; j < this.out.length; j++) this.out[j][i] = values[j];
  }

  /** Recompute confirmed outputs from absolute index `abs` to the end, from the nearest checkpoint. */
  private replayFrom(abs: number): number {
    // Checkpoints at index > abs depend on changed bars; a checkpoint at index == abs is still valid
    // (it captures the state before bar `abs`).
    while (this.checkpoints.length && this.checkpoints[this.checkpoints.length - 1].index > abs) this.checkpoints.pop();
    let start = this.base;
    const cp = this.checkpoints.length ? this.checkpoints[this.checkpoints.length - 1] : null;
    if (cp !== null) {
      this.kernel.restore(cp.state);
      start = cp.index;
    } else {
      if (this.base !== 0) throw new Error('invariant: retained window without a base checkpoint');
      this.kernel.reset();
    }
    const end = this.base + this.times.length;
    for (let j = 0; j < this.out.length; j++) this.out[j].length = start - this.base;
    this.beforeLast = null;
    for (let a = start; a < end; a++) this.step(a, a === end - 1);
    this.refreshProvisional();
    return end - start;
  }

  private refreshProvisional(): void {
    if (this.provisional !== null) this.provisional = { ...this.provisional, values: this.peekValues(this.provisional.x) };
  }

  /** Drop oldest bars in checkpoint-aligned chunks so that a checkpoint always exists at `base`. */
  private trimRetention(): void {
    if (this.times.length <= this.maxBars + this.k) return;
    const targetBase = this.base + this.times.length - this.maxBars;
    let cut = -1;
    for (const cp of this.checkpoints) if (cp.index <= targetBase && cp.index > this.base) cut = cp.index;
    if (cut < 0) return;
    const drop = cut - this.base;
    this.times.splice(0, drop);
    this.inputs.splice(0, drop);
    for (const series of this.out) series.splice(0, drop);
    this.checkpoints = this.checkpoints.filter((c) => c.index >= cut);
    this.base = cut;
  }

  private report(kind: UpdateReport['kind'], changedFrom: number | null, recomputed: number, dropped: boolean): UpdateReport {
    return { kind, changedFrom, recomputedBars: recomputed, droppedProvisional: dropped, diagnostics: [] };
  }
}

function lowerBound(arr: readonly number[], t: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Batch calculation = fresh computation + load. */
export function calculate(spec: IndicatorSpec, bars: readonly OhlcBar[]): Result<IndicatorResult, Diagnostic> {
  const c = new IndicatorComputation(spec);
  const r = c.load(bars);
  return r.ok ? ok(c.result()) : r;
}
