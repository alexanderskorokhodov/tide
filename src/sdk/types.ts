/** Public SDK types. Integrators use only these (and createTide); internals stay private. */
import type { Bar, Instrument, Interval, MarketEvent, PriceObservation, TransportState, DataState, ChartType } from '../core/types';
import type { AnchorSpec } from '../core/normalize';
import type { CalendarSpec } from '../core/calendar';
import type { TideSnapshot } from '../core/snapshot';
import type { ReceiptDiagnostics } from '../core/receiptBars';
import type { DataSource } from '../data/source';
import type { KeyValueStorage } from '../persistence/store';
import type { ResourceCounts } from './resources';
import type { TideAnalytics } from './analytics';
import type { SignalRule, PriceMoveRule, ResolvedSignalRule, SetRulesResult, SignalOccurrence, SignalEvaluation, SignalRuleState, SignalBufferState } from '../core/signals';
import type { SignalsState } from './signals';
import type { Message, MessageKey } from './i18n';
import type { MarketDataStatusView, MarketDataStatusKind, MarketDataStatusReason, MarketDataStatusTone } from '../view/dataStatus';

/** A (partial) message catalog for `TideOptions.messages`. */
export type TideMessages = Partial<Record<MessageKey | (string & {}), Message>>;
export type { Message as TideMessage, MessageKey as TideMessageKey };

export type { TideAnalytics };
/** Semantic market-data status (ADR-0017): what the person sees, derived from DataStatus. */
export type { MarketDataStatusView, MarketDataStatusKind, MarketDataStatusReason, MarketDataStatusTone };
export type { SignalRule, PriceMoveRule, ResolvedSignalRule, SetRulesResult, SignalOccurrence, SignalEvaluation, SignalRuleState, SignalBufferState, SignalsState };

export type { Bar, Instrument, Interval, MarketEvent, PriceObservation, AnchorSpec, CalendarSpec, TideSnapshot, DataSource, ChartType };

export interface TideOptions {
  /** Automatic ingestion. Omit for manual ingestion via setHistory/pushLiveUpdate. */
  dataSource?: DataSource;
  /** Initial defaults (used when nothing compatible was restored). */
  symbol?: string;
  interval?: Interval;
  /** Host context that must win over restored state (e.g. "opened from a portfolio row"). */
  force?: { symbol?: string; interval?: Interval };
  /** Snapshot persistence. Key should be scoped by app/user/widget. false = memory only. */
  persistence?: { key: string; storage?: KeyValueStorage | null } | false;
  theme?: 'auto' | 'light' | 'dark';
  /**
   * UI language and number/date formatting (ADR-0016). Default 'auto': the first of the browser's
   * preferred languages (`navigator.languages`) that has a catalog, else English.
   * A BCP 47 tag forces it: 'ru', 'en-GB', 'ru-RU'… The tag drives Intl formatting; words come from
   * the catalog of its language ('en-GB' → en). A tag without a catalog ('de-DE') formats as
   * de-DE with English words unless `messages` supplies that language.
   */
  locale?: 'auto' | (string & {});
  /**
   * Message overrides or extra languages, by language subtag or exact tag:
   * `{ en: { 'status.closed': 'Market is closed' }, de: { … } }`. Keys are listed in
   * `src/sdk/i18n/en.ts`; a value is a string with `{name}` placeholders or a function
   * `(params, { plural }) => string`. Missing keys fall back to the built-in catalog, then English.
   */
  messages?: Readonly<Record<string, TideMessages>>;
  /** Manual mode: session calendar of the host data (default: 24×7 UTC). */
  calendar?: CalendarSpec;
  /** Manual mode: instrument metadata. */
  instruments?: Instrument[];
  /** Symbols offered in Compare. Default: all instruments except the current one. */
  compareCandidates?: string[];
  features?: { compare?: boolean; events?: boolean; overview?: boolean; volume?: boolean };
  /** Integrator configuration of the end-user chrome (ADR-0017). Nothing here changes data semantics. */
  ui?: TideUiOptions;
  /**
   * Developer Diagnostics Mode (ADR-0017): a panel over the chart with raw runtime states, stream
   * and classifier counters, frame time, history cache, subscriptions and resources. Off by
   * default; never part of the end-user presentation.
   */
  diagnostics?: boolean;
  /**
   * Automatic ingestion only: bounded history cache with stale-while-revalidate, shared by every
   * chart on the same dataSource object (its authorization scope). false = no cache.
   * The first chart on a source fixes the limits. Only official bars are cached.
   */
  historyCache?:
    | false
    | {
        limits?: { maxSeries?: number; maxBarsPerSeries?: number; maxBars?: number };
        /** How long a fetched page counts as fresh, per interval (ms). */
        freshMs?: Partial<Record<Interval, number>>;
        /** Max parallel history requests to the source. */
        maxConcurrent?: number;
      };
}

export interface DataStatus {
  transport: TransportState;
  data: DataState;
  market: 'open' | 'closed' | 'unknown';
  asOf: number | null;
  lastUpdateAt: number | null;
  reconciledUntil: number | null;
}

export interface TideUiOptions {
  /**
   * Data status line: 'full' — status + time of the data (default); 'compact' — status only
   * (the time is still in the tooltip and the accessible name); 'hidden' — render your own from
   * the `status` event.
   */
  status?: 'full' | 'compact' | 'hidden';
  /** An open market silent longer than this shows as Delayed (ms, default 120 000). */
  staleAfterMs?: number;
  /** Intervals offered in the toolbar (default: all). The current interval is always kept. */
  intervals?: Interval[];
  /** Toolbar parts the host does not want (default: all shown). */
  toolbar?: { search?: boolean; chartType?: boolean; more?: boolean };
  /** Manual price scale: drag / wheel on the price axis and the Auto button (default true). */
  priceScale?: boolean;
}

export interface TideEventMap {
  ready: { symbol: string; interval: Interval };
  instrumentChange: { symbol: string };
  timeframeChange: { interval: Interval };
  rangeChange: { from: number; to: number; interval: Interval; followLive: boolean };
  pointSelect: { time: number; interval: Interval; bar: Bar | null };
  anchorChange: { anchor: AnchorSpec | null; baseTime: number | null; status: 'ok' | 'unavailable' | 'none'; detail?: string };
  comparisonChange: { symbols: string[] };
  eventSelect: { event: MarketEvent | null };
  eventCompareChange: { eventIds: string[]; window: { pre: number; post: number }; open: boolean };
  dataState: DataStatus;
  /** Semantic status for the host's own UI (same rules as the built-in status line). */
  status: MarketDataStatusView;
  persistence: { status: 'saved' | 'restored' | 'empty' | 'unavailable' | 'corrupted' | 'failed'; detail?: string; bytes?: number };
  error: { kind: string; message: string };
  /** Signal Engine (ADR-0013): a user rule fired on observed prices. Not a MarketEvent. */
  signal: SignalOccurrence;
  /**
   * ADR-0018: the chart shows another time than the one asked for (restored view, jump, anchor),
   * and why. `market-closed`: no session then — `resolved` is the last bar that closed before it.
   * `missing`: the market was open and the expected bar (`expected`) is absent — a data problem,
   * `resolved` is only the nearest earlier bar shown/offered. `unknown-session`: the calendar does
   * not cover that date.
   */
  dataPresence: DataPresenceInfo;
  destroy: Record<string, never>;
}

export type DataPresenceReason = 'market-closed' | 'missing' | 'unknown-session';

export interface DataPresenceInfo {
  target: 'view' | 'anchor';
  interval: Interval;
  /** Time asked for (bar key: instant intraday, date key daily). */
  requested: number;
  /** Bar key shown (view) or used (anchor, market-closed only); for `missing` the nearest earlier bar, if any. */
  resolved: number | null;
  reason: DataPresenceReason;
  /** `missing`: the expected bar key that is absent. */
  expected: number | null;
}

export type TideEventName = keyof TideEventMap;

export interface TideDiagnostics {
  instanceId: number;
  destroyed: boolean;
  symbol: string;
  interval: Interval;
  bars: number;
  compareBars: Record<string, number>;
  eventDailyBars: number;
  instanceSubscriptions: number;
  sourceSubscriptions: number | null;
  transport: TransportState;
  dataState: DataState;
  lastUpdateAt: number | null;
  stateBytes: number;
  stateWrites: number;
  renders: number;
  overlayRenders: number;
  errors: { at: number; kind: string; message: string }[];
  resources: ResourceCounts;
  duplicatesIgnored: number;
  lateObservations: number;
  staleResponsesIgnored: number;
  gaps: number;
  /** Last snap to another time than asked for, and why (ADR-0018); null if none. */
  presence?: DataPresenceInfo | null;
  /** Receipt-time second bars of the primary series (ADR-0015); null on source-time intervals. */
  secondBars: ReceiptDiagnostics | null;
  generation: number;
  /** Market update classifier outcomes applied to the primary series (append/replace/duplicate/late/reconcile/reject). */
  updates?: Record<'append' | 'replace' | 'duplicate' | 'late' | 'reconcile' | 'reject', number>;
  /** Renderer: per-layer repaint counts and CPU time percentiles (ms), surface memory. */
  render?: RenderDiagnostics;
  /** History cache / loader of the data source shared by instances (automatic ingestion only). */
  history?: HistoryRuntimeDiagnostics | null;
  /** Time-to-first-show / time-to-first-fresh of the initial load and of the last switch (ADR-0012). */
  timing?: LoadTiming;
}

/** Where the first drawn candles of a load came from. */
export type LoadOrigin = 'cache' | 'network' | 'host';

export interface LoadTiming {
  /** ms from createTide() to the first frame with real candles; null until drawn. */
  firstShowMs: number | null;
  firstShowFrom: LoadOrigin | null;
  /** ms from createTide() to the first frame with candles confirmed by the data source. */
  firstFreshMs: number | null;
  /** The latest series/timeframe switch on a running instance (ms from the switch). */
  lastSwitch: { symbol: string; interval: Interval; showMs: number | null; showFrom: LoadOrigin | null; freshMs: number | null } | null;
}

export interface TimingSummary {
  count: number;
  p50: number | null;
  p95: number | null;
  max: number | null;
}

export interface RenderDiagnostics {
  renderer: string;
  surfaces: number;
  backingBytes: number;
  frame: TimingSummary;
  /** Frames where the series layer repainted only the forming bar. */
  partialFrames: number;
  layers: Record<'series' | 'indicators' | 'scales' | 'crosshair', TimingSummary>;
}

export interface HistoryRuntimeDiagnostics {
  cache: { series: number; bars: number; hits: number; staleHits: number; misses: number; evictions: number; limits: { maxSeries: number; maxBars: number; maxBarsPerSeries: number } };
  loader: { started: number; coalesced: number; aborted: number; inFlight: number; queued: number; maxConcurrent: number };
}

export interface Tide {
  setSeries(spec: { symbol: string; interval?: Interval }): void;
  setHistory(bars: Bar[], spec?: { symbol?: string; interval?: Interval }): void;
  pushLiveUpdate(update: PriceObservation | (Bar & { symbol?: string })): void;
  setTimeframe(interval: Interval): void;
  setChartType(type: ChartType): void;
  /** Anchor by bar time on the current interval; null clears. */
  setAnchor(anchor: { time: number } | null): void;
  /** Host-supplied events (replaces source events for the current symbol). */
  setEvents(events: MarketEvent[]): void;
  /** Instrument comparison, or Event Compare selection. null clears instrument comparison. */
  setComparison(spec: { symbols: string[] } | { mode: 'events'; eventIds: string[] } | null): void;
  getSnapshot(): TideSnapshot;
  restoreSnapshot(snapshot: unknown): { ok: boolean; reason?: string };
  resize(width?: number, height?: number): void;
  subscribe<K extends TideEventName>(event: K, listener: (payload: TideEventMap[K]) => void): () => void;
  getDiagnostics(): TideDiagnostics;
  /**
   * Structured, read-only analytical results (deep-frozen plain JSON, schema `tide.analytics` v1):
   * coverage, gaps, visible-range summary, fixed-anchor comparison, event reactions — with units,
   * provenance, timestamp precision and as-of. Same domain computations as the chart; no bulk
   * bar arrays; nothing is sent anywhere. Call it on `dataState` / `rangeChange` / `anchorChange`.
   */
  getAnalytics(): TideAnalytics;
  /**
   * Signal Engine (ADR-0013): replace the whole rule set. Evaluated on every observation this
   * instance receives (stream or pushLiveUpdate) for the rule's symbol. Never throws for bad rules:
   * refusals (invalid, unknown-kind, duplicate-id, version-conflict, stale-version) are listed.
   */
  setRules(rules: SignalRule[]): SetRulesResult;
  /** Called once per signal occurrence; returns unsubscribe. Same as subscribe('signal', fn). */
  onSignal(listener: (signal: SignalOccurrence) => void): () => void;
  /** Rules with armed state and last evaluation, buffers, occurrence history, counters. */
  getSignals(): SignalsState;
  destroy(): void;
}
