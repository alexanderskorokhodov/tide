/**
 * SeriesStore — ordered, de-duplicated bar storage with explicit update rules.
 *
 * Rules (also covered by tests/series.test.ts):
 *  1. Bar identity = bar key `t`. Re-delivered history replaces the bar, never appends a duplicate.
 *  2. Official (history) bars win over provisional (live-aggregated) bars for covered keys.
 *  3. Live observations are bucketed into the current interval:
 *       - newer bucket → new provisional bar;
 *       - same bucket, newer observation time → close moves, high/low extend;
 *       - same bucket, OLDER observation time (late) → high/low may extend, close does NOT move back;
 *       - exact duplicate (same time + price) → ignored;
 *       - observation for an older bucket that is official → ignored, reconciliation requested.
 *  4. A jump of more than one expected bucket during streaming is reported as a stream gap.
 */
import type { Bar, Interval, PriceObservation } from './types';
import type { SessionCalendar } from './calendar';
import { bucketOf, nextBucket } from './timeframes';

export interface MergeResult {
  added: number;
  replaced: number;
  /** Re-delivered bars identical to what is stored (idempotent history). */
  unchanged: number;
  prepended: number;
  /** Bars rejected by validation (non-finite, non-positive prices, negative volume, h/l inconsistent). */
  rejected: number;
}

export type ObservationOutcome =
  | { kind: 'new-bar'; t: number; streamGapFrom?: number }
  | { kind: 'updated'; t: number }
  | { kind: 'late-extended'; t: number }
  | { kind: 'duplicate' }
  | { kind: 'outside-session' }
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

export class SeriesStore {
  readonly symbol: string;
  readonly interval: Interval;
  private _bars: Bar[] = [];
  /** Observation time that last set each provisional bar's close. */
  private lastObsTime = new Map<number, number>();
  private recentObs: string[] = [];
  private recentObsSet = new Set<string>();
  earliestReached = false;
  /** Number of times stream data was ignored as duplicate (diagnostics). */
  duplicatesIgnored = 0;
  lateObservations = 0;

  constructor(symbol: string, interval: Interval) {
    this.symbol = symbol;
    this.interval = interval;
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

  /**
   * Merge bars (any order). Official bars replace existing ones with the same key.
   * Returns how many bars were inserted before the previous first bar (for viewport shifting).
   */
  mergeHistory(input: readonly Bar[], official = true): MergeResult {
    const res: MergeResult = { added: 0, replaced: 0, unchanged: 0, prepended: 0, rejected: 0 };
    if (input.length === 0) return res;
    const sorted = [...input].sort((a, b) => a.t - b.t);
    const firstBefore = this._bars.length ? this._bars[0].t : Infinity;
    // fast path: pure prepend of non-overlapping data (lazy history pages)
    if (this._bars.length && sorted[sorted.length - 1].t < firstBefore) {
      const fresh: Bar[] = [];
      let prevT = -Infinity;
      for (const raw of sorted) {
        if (!validBar(raw)) {
          res.rejected++;
          continue;
        }
        if (raw.t === prevT) continue;
        prevT = raw.t;
        const b: Bar = { t: raw.t, o: raw.o, h: raw.h, l: raw.l, c: raw.c, v: raw.v ?? null };
        if (!official || raw.provisional) b.provisional = true;
        fresh.push(b);
      }
      this._bars = fresh.concat(this._bars);
      res.added = res.prepended = fresh.length;
      return res;
    }
    const bars = this._bars;
    for (const raw of sorted) {
      if (!validBar(raw)) {
        res.rejected++;
        continue;
      }
      const b: Bar = { t: raw.t, o: raw.o, h: raw.h, l: raw.l, c: raw.c, v: raw.v ?? null };
      if (!official || raw.provisional) b.provisional = true;
      const i = lowerBound(bars, b.t);
      if (i < bars.length && bars[i].t === b.t) {
        const existing = bars[i];
        if (!official && !existing.provisional) continue; // never downgrade an official bar
        if (sameBar(existing, b)) {
          res.unchanged++;
          continue;
        }
        bars[i] = b;
        if (official) this.lastObsTime.delete(b.t);
        res.replaced++;
      } else {
        bars.splice(i, 0, b);
        res.added++;
        if (b.t < firstBefore) res.prepended++;
      }
    }
    return res;
  }

  /** Apply a live price observation (see rules in the file header). */
  applyObservation(obs: PriceObservation, cal: SessionCalendar): ObservationOutcome {
    const key = `${obs.time}:${obs.price}`;
    if (this.recentObsSet.has(key)) {
      this.duplicatesIgnored++;
      return { kind: 'duplicate' };
    }
    this.rememberObs(key);
    if (!(obs.price > 0) || !Number.isFinite(obs.price)) return { kind: 'outside-session' };
    const t = bucketOf(obs.time, this.interval, cal);
    if (t === null) return { kind: 'outside-session' };
    const bars = this._bars;
    const last = bars[bars.length - 1];
    if (!last || t > last.t) {
      let streamGapFrom: number | undefined;
      if (last) {
        const expected = nextBucket(last.t, this.interval, cal);
        if (expected < t) streamGapFrom = expected;
      }
      bars.push({ t, o: obs.price, h: obs.price, l: obs.price, c: obs.price, v: null, provisional: true });
      this.lastObsTime.set(t, obs.time);
      return streamGapFrom !== undefined ? { kind: 'new-bar', t, streamGapFrom } : { kind: 'new-bar', t };
    }
    const i = t === last.t ? bars.length - 1 : indexOfTime(bars, t);
    if (i < 0) {
      // Older bucket that we don't hold (e.g. inside a gap). Do not fabricate a bar from one tick.
      this.lateObservations++;
      return { kind: 'stale-official', t };
    }
    const bar = bars[i];
    if (!bar.provisional) {
      // Historical bar is authoritative; late tick may indicate a revision → reconcile.
      this.lateObservations++;
      return { kind: 'stale-official', t };
    }
    const prevTime = this.lastObsTime.get(t) ?? -Infinity;
    const nb: Bar = { ...bar, h: Math.max(bar.h, obs.price), l: Math.min(bar.l, obs.price) };
    if (obs.time >= prevTime) {
      nb.c = obs.price;
      this.lastObsTime.set(t, obs.time);
      bars[i] = nb;
      return i === bars.length - 1 ? { kind: 'updated', t } : { kind: 'late-extended', t };
    }
    this.lateObservations++;
    bars[i] = nb;
    return { kind: 'late-extended', t };
  }

  /** Replace / insert a full bar from a live candle snapshot (manual ingestion). */
  upsertBar(bar: Bar, official: boolean): void {
    this.mergeHistory([bar], official);
  }

  clear(): void {
    this._bars = [];
    this.lastObsTime.clear();
    this.recentObs = [];
    this.recentObsSet.clear();
    this.earliestReached = false;
  }

  private rememberObs(key: string): void {
    this.recentObs.push(key);
    this.recentObsSet.add(key);
    if (this.recentObs.length > DUP_MEMORY) {
      const old = this.recentObs.shift()!;
      this.recentObsSet.delete(old);
    }
  }
}

function sameBar(a: Bar, b: Bar): boolean {
  return a.t === b.t && a.o === b.o && a.h === b.h && a.l === b.l && a.c === b.c && a.v === b.v && Boolean(a.provisional) === Boolean(b.provisional);
}

export function validBar(b: Bar): boolean {
  return (
    Number.isFinite(b.t) &&
    b.o > 0 &&
    b.h > 0 &&
    b.l > 0 &&
    b.c > 0 &&
    (b.v === null || b.v === undefined || (Number.isFinite(b.v) && b.v >= 0)) &&
    Number.isFinite(b.o) &&
    Number.isFinite(b.h) &&
    Number.isFinite(b.l) &&
    Number.isFinite(b.c) &&
    b.l <= Math.min(b.o, b.c) + 1e-9 &&
    b.h >= Math.max(b.o, b.c) - 1e-9
  );
}
