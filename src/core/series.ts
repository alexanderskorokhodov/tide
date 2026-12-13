/**
 * SeriesStore — ordered, de-duplicated bar storage. It APPLIES decisions; the rules live in the
 * pure classifier (./updateClassifier.ts), so history pages, live observations and host-pushed
 * candles go through one rule set (also covered by golden/update-classifier.json):
 *  1. Bar identity = bar key `t`. Re-delivered history replaces the bar, never appends a duplicate.
 *  2. Official (history) bars win over provisional (live-aggregated) bars for covered keys;
 *     an official correction with the same key replaces the stored bar.
 *  3. Live observations are bucketed into the current interval:
 *       - newer bucket → new provisional bar (append);
 *       - same bucket, newer observation time → close moves, high/low extend (replace);
 *       - same bucket, OLDER observation time → high/low may extend, close does NOT move back (late);
 *       - exact duplicate (same time + price) → ignored (duplicate);
 *       - older bucket that is official or not held → untouched, reconciliation requested (reconcile).
 *  4. A jump of more than one expected bucket during streaming is reported as a stream gap.
 *  5. Nothing is fabricated: no bar for a bucket without an observation, no zero volume.
 */
import type { Bar, Interval, PriceObservation } from './shared';
import type { SessionCalendar } from './calendar';
import {
  classifyBar,
  classifyObservation,
  DEFAULT_ORDERING,
  UPDATE_OUTCOMES,
  validBar,
  type OrderingPolicy,
  type SeriesUpdateView,
  type UpdateDecision,
  type UpdateOutcome,
} from './updateClassifier';


export interface MergeResult {
  added: number;
  replaced: number;
  /** Re-delivered bars identical to what is stored (idempotent history). */
  unchanged: number;
  prepended: number;
  /** Bars rejected by validation (non-finite, non-positive prices, negative volume, h/l inconsistent). */
  rejected: number;
  /** Bars left untouched because they need reconciliation (provisional over official, unknown older bucket). */
  deferred: number;
}

export type ObservationOutcome =
  | { kind: 'new-bar'; t: number; streamGapFrom?: number }
  | { kind: 'updated'; t: number }
  | { kind: 'late-extended'; t: number }
  | { kind: 'duplicate' }
  | { kind: 'outside-session' }
  /** Receipt series only (ADR-0015 §2): a delayed, out-of-order or skewed price is not placed in a receipt bucket. */
  | { kind: 'refused'; reason: 'out-of-order' | 'stale' | 'clock-skew' }
  | { kind: 'stale-official'; t: number };

export function lowerBound(bars: readonly Bar[], t: number): number {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].t < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function indexOfTime(bars: readonly Bar[], t: number): number {
  const i = lowerBound(bars, t);
  return i < bars.length && bars[i].t === t ? i : -1;
}

/** Index of the last bar with time <= t, or -1. */
export function indexAtOrBefore(bars: readonly Bar[], t: number): number {
  const i = lowerBound(bars, t);
  if (i < bars.length && bars[i].t === t) return i;
  return i - 1;
}

const DUP_MEMORY = 64;

export class SeriesStore implements SeriesUpdateView {
  readonly symbol: string;
  readonly interval: Interval;
  readonly ordering: OrderingPolicy;
  protected _bars: Bar[] = [];
  /** Observation time that last set each provisional bar's close. */
  private lastObsTime = new Map<number, number>();
  private recentObs: string[] = [];
  private recentObsSet = new Set<string>();
  earliestReached = false;
  /** Number of times stream data was ignored as duplicate (diagnostics). */
  duplicatesIgnored = 0;
  lateObservations = 0;
  /** Count of classifier outcomes applied to this series (bars and observations). */
  readonly outcomes: Record<UpdateOutcome, number> = Object.fromEntries(UPDATE_OUTCOMES.map((o) => [o, 0])) as Record<UpdateOutcome, number>;
  /** Last classifier decision (diagnostics / invalidation). */
  lastDecision: UpdateDecision | null = null;

  constructor(symbol: string, interval: Interval, ordering: OrderingPolicy = DEFAULT_ORDERING) {
    this.symbol = symbol;
    this.interval = interval;
    this.ordering = ordering;
  }

  get bars(): readonly Bar[] {
    return this._bars;
  }

  get length(): number {
    return this._bars.length;
  }

  last(): Bar | undefined {
    return this._bars[this._bars.length - 1];
  }

  closeObservationTime(t: number): number | undefined {
    return this.lastObsTime.get(t);
  }

  seenObservation(time: number, price: number): boolean {
    return this.recentObsSet.has(`${time}:${price}`);
  }

  /**
   * Merge bars (any order). Each bar is classified (append / replace / duplicate / reconcile /
   * reject) and applied. `prepended` = bars inserted before the previous first bar (viewport shift).
   */
  mergeHistory(input: readonly Bar[], official = true): MergeResult {
    const res: MergeResult = { added: 0, replaced: 0, unchanged: 0, prepended: 0, rejected: 0, deferred: 0 };
    if (input.length === 0) return res;
    let ascending = true;
    for (let i = 1; i < input.length && ascending; i++) ascending = input[i - 1].t <= input[i].t;
    const sorted = ascending ? input : [...input].sort((a, b) => a.t - b.t);
    const firstBefore = this._bars.length ? this._bars[0].t : Infinity;
    // fast path: an empty store or a pure prepend of non-overlapping official data (lazy history
    // pages, cache hits). Official bars are immutable here (every change assigns a new object),
    // so they are kept BY REFERENCE: a series shown from the shared cache costs no second copy.
    if (official && sorted[sorted.length - 1].t < firstBefore) {
      const fresh: Bar[] = [];
      let prevT = -Infinity;
      for (const raw of sorted) {
        if (!validBar(raw)) {
          res.rejected++;
          this.count('reject');
          continue;
        }
        if (raw.t === prevT) {
          this.count('duplicate');
          continue;
        }
        if (raw.provisional && this._bars.length) {
          // an unconfirmed bar older than held history is never inserted (an empty store keeps
          // the forming bar of a first page, exactly as the classifier path would append it)
          res.deferred++;
          this.count('reconcile');
          continue;
        }
        prevT = raw.t;
        fresh.push(raw.v === undefined ? { t: raw.t, o: raw.o, h: raw.h, l: raw.l, c: raw.c, v: null } : raw);
        this.count('append');
      }
      this._bars = this._bars.length ? fresh.concat(this._bars) : fresh;
      res.added = res.prepended = fresh.length;
      return res;
    }
    const bars = this._bars;
    for (const raw of sorted) {
      const d = classifyBar(this, raw, official);
      this.lastDecision = d;
      this.count(d.outcome);
      switch (d.outcome) {
        case 'reject':
          res.rejected++;
          break;
        case 'duplicate':
          res.unchanged++;
          break;
        case 'reconcile':
          res.deferred++;
          break;
        case 'replace': {
          const b = copyBar(raw, official);
          bars[d.index] = b;
          if (!b.provisional) this.lastObsTime.delete(b.t);
          res.replaced++;
          break;
        }
        case 'append':
          bars.splice(d.index, 0, copyBar(raw, official));
          res.added++;
          if (raw.t < firstBefore) res.prepended++;
          break;
        case 'late':
          // classifyBar never returns 'late'; observations only
          break;
      }
    }
    return res;
  }

  /**
   * Classify and apply a live price observation (see rules in the file header).
   * `receivedAt` (host clock) is ignored here; receipt series (ADR-0015) key bars by it.
   */
  applyObservation(obs: PriceObservation, cal: SessionCalendar, receivedAt?: number): ObservationOutcome {
    void receivedAt;
    const d = classifyObservation(this, obs, this.interval, cal, this.ordering);
    this.lastDecision = d;
    this.count(d.outcome);
    const bars = this._bars;
    switch (d.outcome) {
      case 'reject':
        return { kind: 'outside-session' };
      case 'duplicate':
        this.duplicatesIgnored++;
        return { kind: 'duplicate' };
      case 'reconcile':
        this.rememberObs(obs);
        this.lateObservations++;
        return { kind: 'stale-official', t: d.t! };
      case 'append': {
        this.rememberObs(obs);
        const t = d.t!;
        bars.push({ t, o: obs.price, h: obs.price, l: obs.price, c: obs.price, v: null, provisional: true });
        this.lastObsTime.set(t, obs.time);
        return d.streamGapFrom !== undefined ? { kind: 'new-bar', t, streamGapFrom: d.streamGapFrom } : { kind: 'new-bar', t };
      }
      case 'replace': {
        this.rememberObs(obs);
        const bar = bars[d.index];
        bars[d.index] = { ...bar, h: Math.max(bar.h, obs.price), l: Math.min(bar.l, obs.price), c: obs.price };
        this.lastObsTime.set(d.t!, obs.time);
        return d.index === bars.length - 1 ? { kind: 'updated', t: d.t! } : { kind: 'late-extended', t: d.t! };
      }
      case 'late': {
        this.rememberObs(obs);
        const bar = bars[d.index];
        bars[d.index] = { ...bar, h: Math.max(bar.h, obs.price), l: Math.min(bar.l, obs.price) };
        this.lateObservations++;
        return { kind: 'late-extended', t: d.t! };
      }
    }
  }

  /** Replace / insert a full bar from a live candle snapshot (manual ingestion). */
  upsertBar(bar: Bar, official: boolean): MergeResult {
    return this.mergeHistory([bar], official);
  }

  clear(): void {
    this._bars = [];
    this.lastObsTime.clear();
    this.recentObs = [];
    this.recentObsSet.clear();
    this.earliestReached = false;
  }

  protected count(o: UpdateOutcome): void {
    this.outcomes[o]++;
  }

  private rememberObs(obs: PriceObservation): void {
    const key = `${obs.time}:${obs.price}`;
    this.recentObs.push(key);
    this.recentObsSet.add(key);
    if (this.recentObs.length > DUP_MEMORY) {
      const old = this.recentObs.shift()!;
      this.recentObsSet.delete(old);
    }
  }
}

function copyBar(raw: Bar, official: boolean): Bar {
  const b: Bar = { t: raw.t, o: raw.o, h: raw.h, l: raw.l, c: raw.c, v: raw.v ?? null };
  if (!official || raw.provisional) b.provisional = true;
  return b;
}
