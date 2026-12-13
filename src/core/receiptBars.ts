/**
 * Receipt-time second bars (ADR-0015): `1s`, `5s`, `15s`.
 *
 * The live source stamps prices with whole minutes (measured 2026-12-13), so a second bar cannot
 * be keyed by the source stamp. A receipt bar is keyed by the instant Tide RECEIVED the price
 * (`receivedAt`, host clock, passed in — this module reads no clock), clamped monotonic per series.
 * It means "these prices reached Tide in this second", never "the market traded in this second".
 *
 * Rules (ADR-0015 §2): valid price → regular session open at the source stamp → source stamp not
 * older than the latest accepted one → fresh (`R − S ≤ maxAge + resolution`, `S − R ≤ maxAge`) →
 * bucket `floor(R / step) · step`: new key appends a provisional bar, same key extends H/L and
 * moves C (arrival order). A repeated (stamp, price) is a real observation, not a duplicate.
 * Nothing is fabricated: no bar without an admitted price, volume unknown (null), every bar
 * provisional. History bars are refused (there is no official second history to merge with).
 * Memory is bounded: `capacity` bars, trimmed amortised at 1.25 × capacity.
 */
import type { Bar, GapRecord, Interval, PriceObservation, ReceiptInterval } from './shared';
import { MINUTE, isReceiptInterval } from './shared';
import type { SessionCalendar } from './calendar';
import { bucketOf, INTRADAY_STEP } from './timeframes';
import { SeriesStore, type MergeResult, type ObservationOutcome } from './series';
import { DEFAULT_ORDERING } from './updateClassifier';

export interface ReceiptSeriesOptions {
  /** Bars kept (default 3 600). The array never exceeds 1.25 × capacity. */
  capacity?: number;
  /** Freshness tolerance in ms on top of the observed source resolution (default 10 000, as ADR-0013). */
  maxAgeMs?: number;
}

export const DEFAULT_RECEIPT_CAPACITY = 3_600;
export const DEFAULT_RECEIPT_MAX_AGE_MS = 10_000;
/** Silence on a receipt interval reported as a gap (ADR-0015 §5; ADR-0013 default maxGap). */
export const RECEIPT_GAP_MS = 15_000;

export interface ReceiptDiagnostics {
  timeBasis: 'receipt';
  stepMs: number;
  capacity: number;
  /** Observed granularity of source stamps: 60 000 while every accepted stamp is a whole minute. */
  sourceResolutionMs: number | null;
  admitted: number;
  refused: { 'out-of-order': number; stale: number; 'clock-skew': number };
  evicted: number;
  /** First receipt instant of this series (the chart starts here: no history). */
  since: number | null;
  lastReceivedAt: number | null;
}

export function receiptStep(interval: ReceiptInterval): number {
  return INTRADAY_STEP[interval];
}

/** Receipt bucket key of a receipt instant. */
export function receiptBucket(receivedAt: number, interval: ReceiptInterval): number {
  const step = receiptStep(interval);
  return Math.floor(receivedAt / step) * step;
}

export class ReceiptSeriesStore extends SeriesStore {
  readonly step: number;
  readonly capacity: number;
  readonly maxAgeMs: number;
  private lastR = -Infinity;
  private lastS = -Infinity;
  private allWholeMinutes = true;
  private since: number | null = null;
  private admitted = 0;
  private evicted = 0;
  private readonly refused = { 'out-of-order': 0, stale: 0, 'clock-skew': 0 };

  constructor(symbol: string, interval: ReceiptInterval, opts: ReceiptSeriesOptions = {}) {
    super(symbol, interval, DEFAULT_ORDERING);
    this.step = receiptStep(interval);
    this.capacity = Math.max(1, Math.floor(opts.capacity ?? DEFAULT_RECEIPT_CAPACITY));
    this.maxAgeMs = opts.maxAgeMs ?? DEFAULT_RECEIPT_MAX_AGE_MS;
    // no history exists for receipt intervals: never ask for older pages
    this.earliestReached = true;
  }

  /** Observed source stamp resolution (null before the first admitted price). */
  get sourceResolutionMs(): number | null {
    return this.admitted ? (this.allWholeMinutes ? MINUTE : 1_000) : null;
  }

  /**
   * Admit one observation received at `receivedAt` (ADR-0015 §2). Without `receivedAt` the
   * observation cannot be placed and is refused as clock-skew: a source stamp is never used as key.
   */
  override applyObservation(obs: PriceObservation, cal: SessionCalendar, receivedAt?: number): ObservationOutcome {
    if (!Number.isFinite(obs.price) || !(obs.price > 0) || !Number.isFinite(obs.time)) {
      this.count('reject');
      return { kind: 'outside-session' };
    }
    if (bucketOf(obs.time, '1min', cal) === null) {
      this.count('reject');
      return { kind: 'outside-session' };
    }
    if (receivedAt === undefined || !Number.isFinite(receivedAt)) return this.refuse('clock-skew');
    if (obs.time < this.lastS) return this.refuse('out-of-order');
    const r = Math.max(receivedAt, this.lastR); // host clock stepping back is clamped
    const resolution = this.allWholeMinutes && obs.time % MINUTE === 0 ? MINUTE : 1_000;
    if (r - obs.time > this.maxAgeMs + resolution) return this.refuse('stale');
    if (obs.time - r > this.maxAgeMs) return this.refuse('clock-skew');

    if (obs.time % MINUTE !== 0) this.allWholeMinutes = false;
    this.lastR = r;
    this.lastS = obs.time;
    this.admitted++;
    if (this.since === null) this.since = r;
    const t = Math.floor(r / this.step) * this.step;
    const bars = this._bars;
    const last = bars[bars.length - 1];
    if (!last || t > last.t) {
      bars.push({ t, o: obs.price, h: obs.price, l: obs.price, c: obs.price, v: null, provisional: true });
      this.count('append');
      this.lastDecision = { outcome: 'append', reason: 'new-bucket', t, index: bars.length - 1 };
      this.trim();
      return { kind: 'new-bar', t };
    }
    // r is monotonic, so t can only be the last key
    bars[bars.length - 1] = { ...last, h: Math.max(last.h, obs.price), l: Math.min(last.l, obs.price), c: obs.price };
    this.count('replace');
    this.lastDecision = { outcome: 'replace', reason: 'same-time-arrival-order', t, index: bars.length - 1 };
    return { kind: 'updated', t };
  }

  /** History, reconciliation and host candles carry no receipt time: refused, never merged (ADR-0015 §3). */
  override mergeHistory(input: readonly Bar[], official = true): MergeResult {
    void official;
    for (let i = 0; i < input.length; i++) this.count('reconcile');
    return { added: 0, replaced: 0, unchanged: 0, prepended: 0, rejected: 0, deferred: input.length };
  }

  override clear(): void {
    super.clear();
    this.earliestReached = true;
    this.lastR = -Infinity;
    this.lastS = -Infinity;
    this.allWholeMinutes = true;
    this.since = null;
  }

  diagnostics(): ReceiptDiagnostics {
    return {
      timeBasis: 'receipt',
      stepMs: this.step,
      capacity: this.capacity,
      sourceResolutionMs: this.sourceResolutionMs,
      admitted: this.admitted,
      refused: { ...this.refused },
      evicted: this.evicted,
      since: this.since,
      lastReceivedAt: Number.isFinite(this.lastR) ? this.lastR : null,
    };
  }

  private refuse(reason: 'out-of-order' | 'stale' | 'clock-skew'): ObservationOutcome {
    this.refused[reason]++;
    this.count('reject');
    return { kind: 'refused', reason };
  }

  private trim(): void {
    const limit = this.capacity + Math.ceil(this.capacity / 4);
    if (this._bars.length < limit) return;
    const drop = this._bars.length - this.capacity;
    this._bars.splice(0, drop);
    this.evicted += drop;
  }
}

/** The store for a series: receipt intervals get a ReceiptSeriesStore (ADR-0015), others the classifier-backed SeriesStore. */
export function createSeriesStore(symbol: string, interval: Interval, opts?: ReceiptSeriesOptions): SeriesStore {
  return isReceiptInterval(interval) ? new ReceiptSeriesStore(symbol, interval, opts) : new SeriesStore(symbol, interval);
}

/**
 * Gaps on a receipt interval: only a silence longer than `minSilenceMs` between consecutive
 * receipt bars. A missing second at ~1 price/s is normal, not missing data. Never repaired.
 */
export function receiptGaps(bars: readonly Bar[], interval: ReceiptInterval, minSilenceMs = RECEIPT_GAP_MS): GapRecord[] {
  const step = receiptStep(interval);
  const out: GapRecord[] = [];
  for (let i = 0; i + 1 < bars.length; i++) {
    const a = bars[i].t;
    const b = bars[i + 1].t;
    if (b - a - step < minSilenceMs) continue;
    out.push({ from: a + step, to: b - step, count: Math.round((b - a) / step) - 1, reason: 'missing' });
  }
  return out;
}
