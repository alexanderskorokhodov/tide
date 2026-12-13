/**
 * presentation/render-model: semantic market-data status (ADR-0017).
 *
 * Projects the technical state of the data runtime (transport × data state × market session ×
 * freshness) onto the few statuses a person needs to judge whether the quote can be trusted:
 * Live, Delayed, Market closed, Reconnecting, Offline, Partial data (+ Loading, Connecting,
 * Unavailable, Host data). It is a READ-ONLY projection: domain/runtime states (`TransportState`,
 * `DataState`) keep their meaning and are still reported verbatim by `getDiagnostics()`.
 *
 * Pure: no DOM, no Intl, no clock — `now` is passed in. No words: the SDK turns `kind`/`reasons`
 * into text through the message catalog, so integrators can rename every status.
 */
import type { DataState, TransportState } from '../core/shared';

export type MarketDataStatusKind =
  | 'loading'
  | 'connecting'
  | 'live'
  | 'delayed'
  | 'closed'
  | 'reconnecting'
  | 'offline'
  | 'partial'
  | 'unavailable'
  /** Manual ingestion: the host owns freshness; Tide does not claim Live or Delayed for it. */
  | 'host';

export type MarketDataStatusTone = 'ok' | 'neutral' | 'warn' | 'error';

/** Why the status is what it is — shown on demand (tooltip / details), never as the headline. */
export type MarketDataStatusReason =
  /** Shown bars come from the local cache; fresh history is being requested. */
  | 'cached'
  /** The live stream is open but no price arrived for longer than `staleAfterMs`. */
  | 'no-recent-updates'
  /** The source has no live stream (history only) or refused the subscription. */
  | 'no-stream'
  /** A reconciliation with official history failed; some bars may be missing or unconfirmed. */
  | 'reconcile-failed'
  /** The last bar is still forming from the price stream (not yet confirmed by history). */
  | 'forming'
  /** Official history is being re-fetched to confirm streamed bars. */
  | 'reconciling';

export interface MarketDataStatusInput {
  /** False in manual mode (setHistory / pushLiveUpdate, no dataSource). */
  hasSource: boolean;
  /** Whether the source declares a live stream at all (`capabilities().live`). */
  sourceLive: boolean;
  hasBars: boolean;
  transport: TransportState;
  data: DataState;
  market: 'open' | 'closed' | 'unknown';
  /** Source time of the newest data shown (ms), if known. */
  asOf: number | null;
  /** Wall-clock time the newest price was received (ms), if any. */
  lastUpdateAt: number | null;
  /** Wall-clock time the stream (re)opened (ms), if known: silence is measured from the later of the two. */
  streamOpenedAt?: number | null;
  /** Wall clock (ms). */
  now: number;
  /** A stream that stays silent longer than this while the market is open counts as Delayed. */
  staleAfterMs: number;
}

export interface MarketDataStatusView {
  kind: MarketDataStatusKind;
  tone: MarketDataStatusTone;
  /** Time the shown data is valid for (source time); null if unknown. Always shown when known. */
  asOf: number | null;
  reasons: MarketDataStatusReason[];
  /** The person can do something useful: retry the connection / the load. */
  canRetry: boolean;
}

/** Default silence threshold for an open market (2 min): longer than any normal pause between ticks. */
export const DEFAULT_STALE_AFTER_MS = 120_000;

const TONE: Record<MarketDataStatusKind, MarketDataStatusTone> = {
  loading: 'neutral',
  connecting: 'neutral',
  live: 'ok',
  delayed: 'warn',
  closed: 'neutral',
  reconnecting: 'warn',
  offline: 'error',
  partial: 'warn',
  unavailable: 'error',
  host: 'neutral',
};

/**
 * Priority (first match wins) — the most decision-relevant problem is the headline:
 * nothing to show → connection lost → incomplete data → session closed → stale → live.
 */
export function presentMarketDataStatus(i: MarketDataStatusInput): MarketDataStatusView {
  const reasons: MarketDataStatusReason[] = [];
  if (i.data === 'forming') reasons.push('forming');
  if (i.data === 'reconciling') reasons.push('reconciling');
  const view = (kind: MarketDataStatusKind, canRetry = false, asOf: number | null = i.asOf): MarketDataStatusView => ({
    kind,
    tone: TONE[kind],
    asOf,
    reasons,
    canRetry,
  });

  if (!i.hasSource) return view(i.hasBars ? 'host' : 'loading');
  if (!i.hasBars) {
    if (i.data === 'error') return view('unavailable', true);
    if (i.transport === 'offline') return view('offline', true);
    return view('loading');
  }
  if (i.transport === 'offline') return view('offline', true);
  if (i.transport === 'retrying') return view('reconnecting', true);
  if (i.data === 'partial') {
    reasons.push('reconcile-failed');
    return view('partial');
  }
  if (i.data === 'error') return view('partial', true);
  if (i.market === 'closed' || i.data === 'market_closed') return view('closed');
  if (i.data === 'cached') {
    reasons.push('cached');
    return view('delayed');
  }
  // a stream is expected but not up yet (first subscribe after a load): not "delayed" yet
  if (i.transport === 'connecting' || (i.transport === 'idle' && i.sourceLive)) return view('connecting');
  const streaming = i.sourceLive && i.transport === 'open';
  if (!streaming) {
    reasons.push('no-stream');
    return view('delayed');
  }
  // open stream: live only while prices keep arriving (an open market never goes silent for
  // minutes), and only after a price actually arrived on this stream
  const since = Math.max(i.lastUpdateAt ?? -Infinity, i.streamOpenedAt ?? -Infinity);
  if (i.market === 'open' && Number.isFinite(since) && i.now - since > i.staleAfterMs) {
    reasons.push('no-recent-updates');
    return view('delayed');
  }
  return view(i.lastUpdateAt === null ? 'connecting' : 'live');
}

/** True when two views would render the same headline (lets the SDK skip DOM work and events). */
export function sameStatus(a: MarketDataStatusView | null, b: MarketDataStatusView): boolean {
  return !!a && a.kind === b.kind && a.asOf === b.asOf && a.canRetry === b.canRetry && a.reasons.join() === b.reasons.join();
}
