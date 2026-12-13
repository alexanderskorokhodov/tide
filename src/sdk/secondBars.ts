/**
 * SDK glue for receipt-time second bars (ADR-0015). TideChart stays a router: which store, which
 * history (none), which gaps, and when not to reconcile are decided here and in
 * core/receiptBars.ts. Receipt time is read from the host clock at the moment Tide handles a price.
 */
import type { Bar, GapRecord, Interval } from '../core/shared';
import { isReceiptInterval } from '../core/shared';
import { findGaps, receiptGaps, ReceiptSeriesStore, type ReceiptDiagnostics, type SessionCalendar, type SeriesStore } from '../core/market-data';
import type { HistoryResponse } from '../data/source';

export { isReceiptInterval };

/** Receipt intervals have no history: the request is answered locally with an empty, final page. */
export function liveOnlyHistory(now: number): HistoryResponse {
  return { bars: [], earliestReached: true, fetchedAt: now, asOf: now, provenance: 'host' };
}

/** Gaps shown on the chart: calendar gaps for source-time intervals, long silences for receipt ones. */
export function gapsFor(bars: readonly Bar[], interval: Interval, cal: SessionCalendar): GapRecord[] {
  return isReceiptInterval(interval) ? receiptGaps(bars, interval) : findGaps(bars, interval, cal);
}

/** Diagnostics of a receipt series, or null for a source-time series. */
export function receiptDiagnostics(store: SeriesStore): ReceiptDiagnostics | null {
  return store instanceof ReceiptSeriesStore ? store.diagnostics() : null;
}
