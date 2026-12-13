/**
 * Versioned, serializable research snapshot. Contains parameters only — never raw market
 * data, keys or runtime handles. `parseSnapshot` validates untrusted input (storage may be
 * corrupted, from an older schema, or edited) and returns null instead of throwing.
 */
import type { ChartType, EventType, Interval } from './shared';
import { EVENT_TYPES, INTERVALS } from './shared';
import type { AnchorSpec } from './research';

export const SNAPSHOT_SCHEMA = 'tide-context';
export const SNAPSHOT_VERSION = 1;

/** Cheap event types (a few API credits each) are on by default. */
export const DEFAULT_SNAPSHOT_EVENT_TYPES: readonly EventType[] = ['earnings', 'dividend', 'split', 'press'];

export type ViewportSnapshot =
  /** Follow the live edge, showing about `bars` bars. */
  | { mode: 'live'; bars: number }
  /** Fixed historical window by bar keys (time domain, not indices). */
  | { mode: 'range'; from: number; to: number };

export interface TideSnapshot {
  schema: typeof SNAPSHOT_SCHEMA;
  version: typeof SNAPSHOT_VERSION;
  revision: number;
  savedAt: number;
  symbol: string;
  interval: Interval;
  chartType: ChartType;
  viewport: ViewportSnapshot | null;
  anchor: AnchorSpec | null;
  comparison: { symbols: string[] } | null;
  /** With an anchor: 'percent' = return from anchor, 'price' = back to absolute prices. */
  scale: 'percent' | 'price';
  events: {
    enabled: boolean;
    /** Event whose card is open. */
    openEventId: string | null;
    /** Event Compare selection: first is the focus event. */
    compareIds: string[];
    window: { pre: number; post: number };
    panelOpen: boolean;
    /** Event types shown (and loaded). Expensive ones are off until switched on. */
    types: EventType[];
  };
  panels: { volume: boolean; overview: boolean };
  /** Last data context the user saw (as-of), for an honest "data from" label on restore. */
  dataAsOf: number | null;
}

export function defaultSnapshot(symbol: string, interval: Interval = '1day'): TideSnapshot {
  return {
    schema: SNAPSHOT_SCHEMA,
    version: SNAPSHOT_VERSION,
    revision: 0,
    savedAt: 0,
    symbol,
    interval,
    chartType: 'candles',
    viewport: null,
    anchor: null,
    comparison: null,
    scale: 'percent',
    events: { enabled: false, openEventId: null, compareIds: [], window: { pre: -1, post: 3 }, panelOpen: false, types: [...DEFAULT_SNAPSHOT_EVENT_TYPES] },
    panels: { volume: true, overview: true },
    dataAsOf: null,
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length < 64;

function parseViewport(v: unknown): ViewportSnapshot | null {
  if (!isObj(v)) return null;
  if (v.mode === 'live' && isNum(v.bars) && v.bars > 0 && v.bars < 100000) return { mode: 'live', bars: v.bars };
  if (v.mode === 'range' && isNum(v.from) && isNum(v.to) && v.from <= v.to) return { mode: 'range', from: v.from, to: v.to };
  return null;
}

function parseAnchor(v: unknown): AnchorSpec | null {
  if (!isObj(v)) return null;
  if (!isNum(v.instant) || !isNum(v.originBarT) || !INTERVALS.includes(v.originInterval as Interval)) return null;
  return { instant: v.instant, originBarT: v.originBarT, originInterval: v.originInterval as Interval, field: 'close' };
}

/** Validate untrusted JSON. Unknown schema/version or wrong shapes → null (caller uses defaults). */
export function parseSnapshot(input: unknown): TideSnapshot | null {
  if (!isObj(input)) return null;
  if (input.schema !== SNAPSHOT_SCHEMA || input.version !== SNAPSHOT_VERSION) return null;
  if (!isStr(input.symbol) || !INTERVALS.includes(input.interval as Interval)) return null;
  const d = defaultSnapshot(input.symbol, input.interval as Interval);
  d.revision = isNum(input.revision) ? input.revision : 0;
  d.savedAt = isNum(input.savedAt) ? input.savedAt : 0;
  d.chartType = input.chartType === 'line' ? 'line' : 'candles';
  d.viewport = parseViewport(input.viewport);
  d.anchor = parseAnchor(input.anchor);
  if (isObj(input.comparison) && Array.isArray(input.comparison.symbols)) {
    const syms = input.comparison.symbols.filter(isStr).slice(0, 3);
    d.comparison = syms.length ? { symbols: syms } : null;
  }
  d.scale = input.scale === 'price' ? 'price' : 'percent';
  if (isObj(input.events)) {
    const e = input.events;
    d.events.enabled = e.enabled === true;
    d.events.openEventId = isStr(e.openEventId) ? e.openEventId : null;
    d.events.compareIds = Array.isArray(e.compareIds) ? e.compareIds.filter(isStr).slice(0, 4) : [];
    if (isObj(e.window) && isNum(e.window.pre) && isNum(e.window.post)) {
      d.events.window = {
        pre: Math.max(-10, Math.min(-1, Math.round(e.window.pre))),
        post: Math.max(1, Math.min(20, Math.round(e.window.post))),
      };
    }
    d.events.panelOpen = e.panelOpen === true;
    // absent in older snapshots → defaults; unknown values dropped
    if (Array.isArray(e.types)) d.events.types = EVENT_TYPES.filter((t) => (e.types as unknown[]).includes(t));
  }
  if (isObj(input.panels)) {
    d.panels.volume = input.panels.volume !== false;
    d.panels.overview = input.panels.overview !== false;
  }
  d.dataAsOf = isNum(input.dataAsOf) ? input.dataAsOf : null;
  return d;
}
