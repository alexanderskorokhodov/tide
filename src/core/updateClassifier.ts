/**
 * Market update classifier — the single owner of "what does this update mean for the series".
 *
 * Pure: (read-only series view, update, interval, calendar, ordering policy) → decision.
 * No mutation, no clock, no I/O. SeriesStore applies the decision; the runtime, diagnostics,
 * renderer invalidation and agents read the same decision, so the rule exists exactly once
 * and can be reproduced on another platform from docs/architecture/golden/update-classifier.json.
 *
 * Outcomes:
 *   append     — a bar key the series does not hold yet (new bucket, prepended or inserted history).
 *   replace    — same bar key, legitimate newer content (newer observation, official correction,
 *                official over provisional). A matching timestamp alone never rejects a correction.
 *   duplicate  — exactly the same observation (time + price) or an identical bar: idempotent no-op.
 *                Exception: a price that comes back within one source timestamp and would change
 *                the forming close is a new observation (see movesCloseWithinStamp).
 *   late       — an older observation for a provisional bar we hold: may extend high/low,
 *                never moves close backwards.
 *   reconcile  — cannot be applied safely (bucket already official, bucket not held,
 *                provisional over official): leave the series untouched and ask history.
 *   reject     — invalid input (non-finite / non-positive price, inconsistent OHLC, outside session).
 *
 * Nothing here creates an observation: a bucket without data stays absent (no carried-forward
 * close, no zero volume). Sparse observations only ever touch the bucket they belong to.
 */
import type { Bar, Interval, PriceObservation } from './shared';
import type { SessionCalendar } from './calendar';
import { bucketOf, nextBucket } from './timeframes';

export type UpdateOutcome = 'append' | 'replace' | 'duplicate' | 'late' | 'reconcile' | 'reject';

export const UPDATE_OUTCOMES: readonly UpdateOutcome[] = ['append', 'replace', 'duplicate', 'late', 'reconcile', 'reject'];

export type UpdateReason =
  // append
  | 'new-bucket'
  | 'prepend'
  | 'insert'
  // replace
  | 'newer-observation'
  | 'same-time-arrival-order'
  | 'official-correction'
  | 'official-over-provisional'
  | 'provisional-revision'
  // duplicate
  | 'same-observation'
  | 'identical-bar'
  // late
  | 'older-observation'
  // reconcile
  | 'official-bucket'
  | 'unknown-bucket'
  | 'provisional-over-official'
  // reject
  | 'invalid-price'
  | 'invalid-bar'
  | 'outside-session';

export interface UpdateDecision {
  outcome: UpdateOutcome;
  reason: UpdateReason;
  /** Bar key the update belongs to; null when it cannot be bucketed (rejected). */
  t: number | null;
  /** Index of the held bar (replace/duplicate/late/reconcile) or the insertion index (append); -1 if none. */
  index: number;
  /** append of a new bucket: first expected bucket that was skipped (stream gap), if any. */
  streamGapFrom?: number;
}

/**
 * Explicit source-ordering policy. The provider documents no event id / sequence for price
 * events (contract §10), so equal timestamps are broken by a LOCAL rule — this is not a claim
 * about exchange order.
 */
export interface OrderingPolicy {
  /** Two different observations with the same source timestamp for one provisional bar. */
  sameTimestamp: 'last-arrival-wins' | 'first-arrival-wins';
}

export const DEFAULT_ORDERING: OrderingPolicy = { sameTimestamp: 'last-arrival-wins' };

/** What the classifier may read about a series (SeriesStore implements it). */
export interface SeriesUpdateView {
  readonly bars: readonly Bar[];
  /** Source time of the observation that last set this provisional bar's close. */
  closeObservationTime(t: number): number | undefined;
  /** True when exactly this observation (time + price) was seen recently. */
  seenObservation(time: number, price: number): boolean;
}

export function classifyObservation(
  view: SeriesUpdateView,
  obs: PriceObservation,
  interval: Interval,
  cal: SessionCalendar,
  policy: OrderingPolicy = DEFAULT_ORDERING,
): UpdateDecision {
  if (!Number.isFinite(obs.price) || !(obs.price > 0) || !Number.isFinite(obs.time)) return { outcome: 'reject', reason: 'invalid-price', t: null, index: -1 };
  if (view.seenObservation(obs.time, obs.price) && !movesCloseWithinStamp(view, obs, interval, cal, policy)) {
    return { outcome: 'duplicate', reason: 'same-observation', t: null, index: -1 };
  }
  const t = bucketOf(obs.time, interval, cal);
  if (t === null) return { outcome: 'reject', reason: 'outside-session', t: null, index: -1 };
  const bars = view.bars;
  const last = bars[bars.length - 1];
  if (!last || t > last.t) {
    const d: UpdateDecision = { outcome: 'append', reason: 'new-bucket', t, index: bars.length };
    if (last) {
      const expected = nextBucket(last.t, interval, cal);
      if (expected < t) d.streamGapFrom = expected;
    }
    return d;
  }
  const index = t === last.t ? bars.length - 1 : findIndex(bars, t);
  // A bucket we do not hold (e.g. inside a gap): one tick is not a bar — ask history instead.
  if (index < 0) return { outcome: 'reconcile', reason: 'unknown-bucket', t, index: -1 };
  // Official history is authoritative; a later tick for it may signal a revision → reconcile.
  if (!bars[index].provisional) return { outcome: 'reconcile', reason: 'official-bucket', t, index };
  const prev = view.closeObservationTime(t) ?? -Infinity;
  if (obs.time > prev) return { outcome: 'replace', reason: 'newer-observation', t, index };
  if (obs.time === prev) {
    return policy.sameTimestamp === 'last-arrival-wins'
      ? { outcome: 'replace', reason: 'same-time-arrival-order', t, index }
      : { outcome: 'late', reason: 'same-time-arrival-order', t, index };
  }
  return { outcome: 'late', reason: 'older-observation', t, index };
}

/**
 * A source may stamp many observations with ONE timestamp (measured 2026-12-13: the Twelve Data
 * stream stamps BTC/USD prices with whole minutes, ~1 price/s). Then "same time + same price as
 * an earlier observation" does not prove a re-delivery: the price can come back within the stamp
 * (A, B, A). Under last-arrival-wins that third observation must move the close back to A, so it
 * is not a duplicate when it would change the close of the provisional bar it belongs to. An
 * exact repeat of the current close stays a duplicate (idempotent replay).
 */
function movesCloseWithinStamp(view: SeriesUpdateView, obs: PriceObservation, interval: Interval, cal: SessionCalendar, policy: OrderingPolicy): boolean {
  if (policy.sameTimestamp !== 'last-arrival-wins') return false;
  const t = bucketOf(obs.time, interval, cal);
  if (t === null) return false;
  const i = findIndex(view.bars, t);
  if (i < 0 || !view.bars[i].provisional) return false;
  return view.closeObservationTime(t) === obs.time && view.bars[i].c !== obs.price;
}

/**
 * Classify one bar snapshot (history page, reconciliation or a host-pushed candle).
 * `official` = final history from the source; provisional bars are locally formed or unconfirmed.
 */
export function classifyBar(view: Pick<SeriesUpdateView, 'bars'>, bar: Bar, official: boolean): UpdateDecision {
  if (!validBar(bar)) return { outcome: 'reject', reason: 'invalid-bar', t: Number.isFinite(bar.t) ? bar.t : null, index: -1 };
  const bars = view.bars;
  const incomingOfficial = official && !bar.provisional;
  const i = lowerBoundOf(bars, bar.t);
  if (i < bars.length && bars[i].t === bar.t) {
    const held = bars[i];
    if (!held.provisional && !incomingOfficial) return { outcome: 'reconcile', reason: 'provisional-over-official', t: bar.t, index: i };
    if (sameContent(held, bar, incomingOfficial)) return { outcome: 'duplicate', reason: 'identical-bar', t: bar.t, index: i };
    const reason: UpdateReason = !held.provisional ? 'official-correction' : incomingOfficial ? 'official-over-provisional' : 'provisional-revision';
    return { outcome: 'replace', reason, t: bar.t, index: i };
  }
  if (i === bars.length) return { outcome: 'append', reason: 'new-bucket', t: bar.t, index: i };
  if (!incomingOfficial) {
    // a locally formed candle for an older bucket we never held: not inserted into history
    return { outcome: 'reconcile', reason: 'unknown-bucket', t: bar.t, index: -1 };
  }
  return { outcome: 'append', reason: i === 0 ? 'prepend' : 'insert', t: bar.t, index: i };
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

function sameContent(a: Bar, b: Bar, bOfficial: boolean): boolean {
  return a.o === b.o && a.h === b.h && a.l === b.l && a.c === b.c && (a.v ?? null) === (b.v ?? null) && Boolean(a.provisional) === !bOfficial;
}

function lowerBoundOf(bars: readonly Bar[], t: number): number {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].t < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function findIndex(bars: readonly Bar[], t: number): number {
  const i = lowerBoundOf(bars, t);
  return i < bars.length && bars[i].t === t ? i : -1;
}
