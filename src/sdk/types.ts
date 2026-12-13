/** Public SDK types. Integrators use only these (and createTide); internals stay private. */
import type { Bar, Instrument, Interval, MarketEvent, PriceObservation, TransportState, DataState, ChartType } from '../core/types';
import type { AnchorSpec } from '../core/normalize';
import type { CalendarSpec } from '../core/calendar';
import type { TideSnapshot } from '../core/snapshot';
import type { DataSource } from '../data/source';
import type { KeyValueStorage } from '../persistence/store';
import type { ResourceCounts } from './resources';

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
  locale?: string;
  /** Manual mode: session calendar of the host data (default: 24×7 UTC). */
  calendar?: CalendarSpec;
  /** Manual mode: instrument metadata. */
  instruments?: Instrument[];
  /** Symbols offered in Compare. Default: all instruments except the current one. */
  compareCandidates?: string[];
  features?: { compare?: boolean; events?: boolean; overview?: boolean; volume?: boolean };
}

export interface DataStatus {
  transport: TransportState;
  data: DataState;
  market: 'open' | 'closed' | 'unknown';
  asOf: number | null;
  lastUpdateAt: number | null;
  reconciledUntil: number | null;
  synthetic: boolean;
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
  persistence: { status: 'saved' | 'restored' | 'empty' | 'unavailable' | 'corrupted' | 'failed'; detail?: string; bytes?: number };
  error: { kind: string; message: string };
  destroy: Record<string, never>;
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
  generation: number;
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
  destroy(): void;
}
