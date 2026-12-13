/**
 * Provider-neutral data source contract. The chart never talks to a provider directly:
 * history and live are separate paths, reconciled by the chart runtime.
 */
import type { Bar, EventType, Instrument, Interval, MarketEvent, PriceObservation, QuarterStatement, TransportState } from '../core/shared';
import type { CalendarSpec } from '../core/market-data';

export interface HistoryRequest {
  symbol: string;
  interval: Interval;
  /** Return bars with key strictly before this key (lazy paging to the left). */
  endBefore?: number;
  /** Or an explicit inclusive key range (reconciliation). */
  range?: { from: number; to: number };
  limit: number;
  /**
   * Scheduling hint for a quota-limited provider: `interactive` answers the user's current action
   * (the series on screen), `background` can wait (older pages, comparisons, reconciliation).
   * Not part of the request identity: identical requests still share one call.
   */
  priority?: 'interactive' | 'background';
}

export interface HistoryResponse {
  bars: Bar[];
  /** True when the source has no older bars for this series (end of available history). */
  earliestReached: boolean;
  fetchedAt: number;
  /** Source clock at response time; bars at/after the forming bucket are provisional. */
  asOf: number;
  provenance: 'twelvedata' | 'host';
}

export interface SourceCapabilities {
  id: string;
  label: string;
  intervals: Interval[];
  live: boolean;
  events: boolean;
  /** Attribution text that must be shown near the data. */
  attribution: string;
  /** Engineering note (diagnostics only; the product UI never shows it). */
  note?: string;
  /**
   * Data provider brand for the attribution under the chart and the first-load indicator.
   * `logoUrl` must be the provider's original asset (served by the host); without it the
   * name is shown as plain text. Attribution is a source credit, not a partnership claim.
   */
  brand?: { name: string; href: string; logoUrl?: string; /** Variant for dark backgrounds. */ logoUrlOnDark?: string };
}

export type StreamMessage =
  | { type: 'price'; obs: PriceObservation }
  | { type: 'transport'; state: TransportState; attempt?: number; retryInMs?: number; detail?: string }
  | { type: 'market'; state: 'open' | 'closed' | 'unknown'; detail?: string }
  | { type: 'subscription'; symbol: string; ok: boolean; detail?: string };

export type DataErrorKind = 'network' | 'rate_limit' | 'auth' | 'entitlement' | 'not_found' | 'no_history' | 'provider' | 'aborted';

export class DataError extends Error {
  readonly kind: DataErrorKind;
  /** rate_limit: when a retry is expected to fit the quota again (ms), if the source knows. */
  readonly retryAfterMs: number | null;
  constructor(kind: DataErrorKind, message: string, retryAfterMs: number | null = null) {
    super(message);
    this.kind = kind;
    this.name = 'DataError';
    this.retryAfterMs = retryAfterMs;
  }
}

/** A search result: the listing, and whether this prototype can chart it (it needs a session calendar). */
export interface InstrumentMatch extends Instrument {
  supported: boolean;
  /** Why it cannot be opened (unsupported only): English fallback text. */
  reason?: string;
  /** Machine-readable reason; the SDK words it per locale (ADR-0016). */
  reasonCode?: 'fx-calendar' | 'exchange-calendar';
  /** Browsing group of the instrument catalog (ADR-0018); the SDK words it per locale. */
  group?: InstrumentGroup;
}

/** Groups of the browsable instrument list, in display order (chartable kinds first). */
export const INSTRUMENT_GROUPS = ['stocks', 'funds', 'crypto', 'fx', 'other'] as const;
export type InstrumentGroup = (typeof INSTRUMENT_GROUPS)[number];

/** The browsable list of a source (ADR-0018): loaded once, searched locally. */
export interface InstrumentCatalog {
  items: InstrumentMatch[];
  /** Source time the list was built. */
  fetchedAt: number;
  /** False when some lists were not available (plan, provider error): remote search still covers them. */
  complete: boolean;
}

export interface DataSource {
  capabilities(): SourceCapabilities;
  instruments(): Promise<Instrument[]>;
  /**
   * Browsable instrument list (optional, ADR-0018). Loaded ONCE and cached by the source (and its
   * transport); the SDK filters it locally on every keystroke and uses `searchInstruments` only for
   * queries the list cannot answer.
   */
  instrumentCatalog?(signal: AbortSignal): Promise<InstrumentCatalog>;
  /** Find instruments by ticker or name (optional: sources with a fixed list omit it). */
  searchInstruments?(query: string, signal: AbortSignal): Promise<InstrumentMatch[]>;
  /** Look up a symbol not in `instruments()` (e.g. restored from a snapshot); null if unknown. */
  resolveInstrument?(symbol: string, signal: AbortSignal): Promise<Instrument | null>;
  /** Make a found instrument known to the source (calendar, exchange) before it is opened. */
  rememberInstrument?(instrument: Instrument): void;
  /** Session calendar description for a symbol (the core never hard-codes one). */
  calendar(symbol: string): CalendarSpec;
  loadHistory(req: HistoryRequest, signal: AbortSignal): Promise<HistoryResponse>;
  /** Events of the requested types. A type the plan or source cannot give is an issue, not a failure. */
  loadEvents(symbol: string, signal: AbortSignal, types?: readonly EventType[]): Promise<EventsResponse>;
  /** Subscribe to live messages for a symbol. Returns an idempotent unsubscribe. */
  subscribe(symbol: string, listener: (msg: StreamMessage) => void): () => void;
  /** Source clock (wall clock for real providers). */
  now(): number;
  /** Diagnostics: active subscription leases across all consumers. */
  activeSubscriptions(): number;
}

export function abortError(): DataError {
  return new DataError('aborted', 'Request aborted');
}

/** Storage port for the research snapshot (localStorage in the browser, anything key-value elsewhere). */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface EventsResponse {
  events: MarketEvent[];
  /** Types that were asked for but could not be loaded (plan, provider error), with the reason. */
  issues: { type: EventType; reason: string; kind?: DataErrorKind }[];
  /** Snapshot context that is not a dated event (analyst price-target consensus). */
  context?: {
    priceTarget?: { high: number; median: number; low: number; average: number; currency: string } | null;
    /** Analyst recommendation counts by month, newest first ("current_month", "previous_month", …). */
    recommendations?: { month: string; strongBuy: number; buy: number; hold: number; sell: number; strongSell: number }[] | null;
    /** Consensus for the next reports (forward-looking, as of today). */
    nextQuarter?: { fiscalDate: string; epsAvg: number | null; epsLow: number | null; epsHigh: number | null; analysts: number | null; revenueAvg: number | null } | null;
    /** Quarterly income statements, newest first (the plan may limit how far back). */
    statements?: QuarterStatement[] | null;
  };
}

/** Types Twelve Data gives only on Ultra/Enterprise (on lower plans — only for its demo symbol AAPL). */
export const ULTRA_EVENT_TYPES: readonly EventType[] = ['analyst', 'filing'];

/** Rough API cost of each event type for one symbol (Twelve Data credits). Engineering data: never shown in the product UI. */
export const EVENT_COST: Record<EventType, number> = { earnings: 120, dividend: 20, split: 20, press: 3, insider: 200, analyst: 375, filing: 300 };
