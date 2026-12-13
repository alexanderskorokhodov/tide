/**
 * Provider-neutral data source contract. The chart never talks to a provider directly:
 * history and live are separate paths, reconciled by the chart runtime.
 */
import type { Bar, Instrument, Interval, MarketEvent, PriceObservation, TransportState } from '../core/types';
import type { CalendarSpec } from '../core/calendar';

export interface HistoryRequest {
  symbol: string;
  interval: Interval;
  /** Return bars with key strictly before this key (lazy paging to the left). */
  endBefore?: number;
  /** Or an explicit inclusive key range (reconciliation). */
  range?: { from: number; to: number };
  limit: number;
}

export interface HistoryResponse {
  bars: Bar[];
  /** True when the source has no older bars for this series (end of available history). */
  earliestReached: boolean;
  fetchedAt: number;
  /** Source clock at response time; bars at/after the forming bucket are provisional. */
  asOf: number;
  provenance: 'synthetic' | 'twelvedata' | 'host';
}

export interface SourceCapabilities {
  id: string;
  label: string;
  synthetic: boolean;
  intervals: Interval[];
  live: boolean;
  events: boolean;
  /** Attribution text that must be shown near the data. */
  attribution: string;
  /** Free-text limitation shown in the data context chip, e.g. "Replay of synthetic session". */
  note?: string;
}

export type StreamMessage =
  | { type: 'price'; obs: PriceObservation }
  | { type: 'transport'; state: TransportState; attempt?: number; retryInMs?: number; detail?: string }
  | { type: 'market'; state: 'open' | 'closed' | 'unknown'; detail?: string }
  | { type: 'subscription'; symbol: string; ok: boolean; detail?: string };

export type DataErrorKind = 'network' | 'rate_limit' | 'auth' | 'entitlement' | 'not_found' | 'no_history' | 'provider' | 'aborted';

export class DataError extends Error {
  readonly kind: DataErrorKind;
  constructor(kind: DataErrorKind, message: string) {
    super(message);
    this.kind = kind;
    this.name = 'DataError';
  }
}

export interface DataSource {
  capabilities(): SourceCapabilities;
  instruments(): Promise<Instrument[]>;
  /** Session calendar description for a symbol (the core never hard-codes one). */
  calendar(symbol: string): CalendarSpec;
  loadHistory(req: HistoryRequest, signal: AbortSignal): Promise<HistoryResponse>;
  loadEvents(symbol: string, signal: AbortSignal): Promise<MarketEvent[]>;
  /** Subscribe to live messages for a symbol. Returns an idempotent unsubscribe. */
  subscribe(symbol: string, listener: (msg: StreamMessage) => void): () => void;
  /** Source clock (replay clock for fixtures, wall clock for real providers). */
  now(): number;
  /** Diagnostics: active subscription leases across all consumers. */
  activeSubscriptions(): number;
}

export function abortError(): DataError {
  return new DataError('aborted', 'Request aborted');
}

/** Sleep that rejects on abort. */
export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    const id = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(id);
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
