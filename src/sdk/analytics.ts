/**
 * Read-only analytical results for hosts and AI agents (`tide.getAnalytics()`).
 *
 * A projection, not a second model: every number comes from the same domain functions the
 * chart uses (research: pctChange / spreadPP / eventTrajectory / reactionSummary; market-data:
 * gaps and coverage), so an agent reads exactly what the user sees. Output is plain JSON,
 * deep-frozen, bounded in size (no bulk bar arrays), with explicit units, provenance,
 * coverage, timestamp precision and as-of. Absent data stays null — never 0, never filled.
 * No network, storage or external transmission: the host decides what to do with it.
 */
import type { Bar, DataState, GapRecord, Instrument, Interval, MarketEvent, TransportState } from '../core/shared';
import { isoDate } from '../core/shared';
import { isIntraday, type SessionCalendar } from '../core/market-data';
import { eventTrajectory, pctChange, reactionSummary, spreadPP, valueAt, type AnchorSpec } from '../core/research';
import type { SourceCapabilities } from '../data/source';

/** Two independent status axes plus as-of (same values as the `dataState` event). */
export interface AnalyticsStatus {
  transport: TransportState;
  data: DataState;
  market: 'open' | 'closed' | 'unknown';
  asOf: number | null;
  lastUpdateAt: number | null;
  reconciledUntil: number | null;
}

export const ANALYTICS_SCHEMA = 'tide.analytics';
export const ANALYTICS_VERSION = 1;
const MAX_GAPS = 20;

export interface AnalyticsTime {
  /** UtcMillis for intraday intervals; trading-date key (Date.UTC of the exchange-local date) for 1day/1week. */
  t: number;
  /** ISO 8601: instant (…Z) for intraday, YYYY-MM-DD trading date for daily/weekly. */
  iso: string;
}

export interface TideAnalytics {
  schema: typeof ANALYTICS_SCHEMA;
  version: typeof ANALYTICS_VERSION;
  /** Wall-clock time the projection was made (UtcMillis). */
  generatedAt: number;
  units: { time: string; percent: string; percentagePoints: string; price: string; volume: string };
  series: {
    symbol: string;
    interval: Interval;
    instrument: Pick<Instrument, 'symbol' | 'name' | 'exchange' | 'currency' | 'kind'> | null;
    timezone: string;
    timePrecision: 'trading-date' | 'utc-instant';
    provenance: { source: string; label: string; attribution: string | null };
  };
  status: AnalyticsStatus;
  coverage: {
    bars: number;
    loadedFrom: AnalyticsTime | null;
    loadedTo: AnalyticsTime | null;
    earliestReached: boolean;
    /** Locally formed / unconfirmed bars (live tail); not official history. */
    provisionalBars: number;
    lastOfficial: AnalyticsTime | null;
    gaps: { from: AnalyticsTime; to: AnalyticsTime; missingBars: number; reason: GapRecord['reason']; repaired: boolean }[];
    gapsTotal: number;
  };
  view: { from: AnalyticsTime | null; to: AnalyticsTime | null; bars: number; followLive: boolean };
  /** Summary of the visible range of the primary series. */
  range: null | {
    from: AnalyticsTime;
    to: AnalyticsTime;
    bars: number;
    open: number;
    close: number;
    high: number;
    low: number;
    /** % change of close vs the first visible open. */
    changePct: number | null;
    /** Sum of known volumes; null when no bar in range has a known volume. */
    volume: number | null;
    volumeUnknownBars: number;
    includesProvisional: boolean;
  };
  comparison: null | {
    anchor: { originInterval: Interval; originBar: AnalyticsTime; instant: number; base: AnalyticsTime | null; status: 'ok' | 'unavailable'; detail: string | null; shiftedToCommonBase: boolean };
    /** Values at the primary series' last bar; `changePct` relative to each series' own base close. */
    at: AnalyticsTime | null;
    /**
     * `baseBar`: the bar whose close is the base. It differs from `anchor.base` only when that
     * series' market was closed at the base instant (`baseAsOf`: its last close before it).
     */
    series: { symbol: string; baseClose: number | null; baseBar: AnalyticsTime | null; baseAsOf: boolean; close: number | null; changePct: number | null }[];
    /** Primary minus each comparison, percentage points. */
    spreads: { symbol: string; pp: number | null }[];
  };
  events: {
    openEventId: string | null;
    window: { pre: number; post: number };
    compared: {
      id: string;
      type: string;
      date: string;
      timing: string;
      source: string;
      status: 'ok' | 'unavailable';
      detail: string | null;
      baseDay: string | null;
      reactDay: string | null;
      baseClose: number | null;
      /** Session-0 close vs base close and overnight gap (open vs base close), %. */
      day0Pct: number | null;
      gapPct: number | null;
      reaction: { k: number; day: string; pct: number | null; future: boolean }[];
      missingSessions: number;
      incomplete: boolean;
    }[];
  };
}

/** What the chart hands to the projection (read-only views of its state). */
export interface AnalyticsInput {
  now: number;
  symbol: string;
  interval: Interval;
  instrument: Instrument | null;
  cal: SessionCalendar;
  capabilities: SourceCapabilities | null;
  status: AnalyticsStatus;
  bars: readonly Bar[];
  earliestReached: boolean;
  gaps: readonly GapRecord[];
  repaired: readonly { from: number; to: number; count: number }[];
  visible: { from: number; to: number } | null;
  followLive: boolean;
  anchor: AnchorSpec | null;
  anchorState: { ok: boolean; barT: number | null; bases: number[]; shifted: boolean; detail?: string; asOf?: (number | null)[]; symbols?: string[] } | null;
  compare: readonly { symbol: string; bars: readonly Bar[] }[];
  openEventId: string | null;
  ecWindow: { pre: number; post: number };
  comparedEvents: readonly MarketEvent[];
  eventDaily: readonly Bar[];
  eventCal: SessionCalendar;
}

export function buildAnalytics(x: AnalyticsInput): TideAnalytics {
  const daily = !isIntraday(x.interval);
  const at = (t: number): AnalyticsTime => ({ t, iso: daily ? isoDate(t) : new Date(t).toISOString() });
  const opt = (t: number | null | undefined) => (t === null || t === undefined || !Number.isFinite(t) ? null : at(t));
  const fin = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? null : v);
  const bars = x.bars;
  const last = bars[bars.length - 1];

  let provisional = 0;
  let lastOfficial: number | null = null;
  for (let i = bars.length - 1; i >= 0; i--) {
    if (bars[i].provisional) provisional++;
    else if (lastOfficial === null) lastOfficial = bars[i].t;
  }

  const gaps = [
    ...x.gaps.map((g) => ({ from: at(g.from), to: at(g.to), missingBars: g.count, reason: g.reason, repaired: false })),
    ...x.repaired.filter((r) => !x.gaps.some((g) => g.from === r.from)).map((r) => ({ from: at(r.from), to: at(r.to), missingBars: r.count, reason: 'stream_gap' as const, repaired: true })),
  ].sort((a, b) => b.from.t - a.from.t);

  // ---- visible range
  let range: TideAnalytics['range'] = null;
  let view: TideAnalytics['view'] = { from: null, to: null, bars: 0, followLive: x.followLive };
  if (x.visible && bars.length) {
    const lo = Math.max(0, Math.min(bars.length - 1, x.visible.from));
    const hi = Math.max(lo, Math.min(bars.length - 1, x.visible.to));
    view = { from: at(bars[lo].t), to: at(bars[hi].t), bars: hi - lo + 1, followLive: x.followLive };
    let high = -Infinity;
    let low = Infinity;
    let vol = 0;
    let known = 0;
    let unknown = 0;
    let prov = false;
    for (let i = lo; i <= hi; i++) {
      const b = bars[i];
      if (b.h > high) high = b.h;
      if (b.l < low) low = b.l;
      if (b.v === null || b.v === undefined) unknown++;
      else {
        vol += b.v;
        known++;
      }
      if (b.provisional) prov = true;
    }
    range = {
      from: at(bars[lo].t),
      to: at(bars[hi].t),
      bars: hi - lo + 1,
      open: bars[lo].o,
      close: bars[hi].c,
      high,
      low,
      changePct: fin(pctChange(bars[hi].c, bars[lo].o)),
      volume: known ? vol : null,
      volumeUnknownBars: unknown,
      includesProvisional: prov,
    };
  }

  // ---- fixed-anchor comparison (same bases the chart draws with)
  let comparison: TideAnalytics['comparison'] = null;
  if (x.anchor) {
    const st = x.anchorState;
    const ok = Boolean(st?.ok);
    const lastT = last?.t ?? null;
    const series = [{ symbol: x.symbol, bars }, ...x.compare].map((s, k) => {
      // bases are matched by symbol: a comparison still loading has none yet
      const idx = st?.symbols ? st.symbols.indexOf(s.symbol) : k;
      const has = ok && idx >= 0;
      const baseClose = has ? fin(st!.bases[idx]) : null;
      const asOfT = has ? (st!.asOf?.[idx] ?? null) : null;
      const baseBar = has ? (asOfT !== null ? at(asOfT) : opt(st!.barT)) : null;
      const close = lastT === null ? null : fin(valueAt(s.bars, lastT));
      return { symbol: s.symbol, baseClose, baseBar, baseAsOf: asOfT !== null, close, changePct: baseClose !== null && close !== null ? fin(pctChange(close, baseClose)) : null };
    });
    const primaryPct = series[0].changePct;
    comparison = {
      anchor: {
        originInterval: x.anchor.originInterval,
        originBar: at(x.anchor.originBarT),
        instant: x.anchor.instant,
        base: ok ? opt(st!.barT) : null,
        status: ok ? 'ok' : 'unavailable',
        detail: st?.detail ?? null,
        shiftedToCommonBase: Boolean(st?.shifted),
      },
      at: opt(lastT),
      series,
      spreads: series.slice(1).map((s) => ({ symbol: s.symbol, pp: primaryPct !== null && s.changePct !== null ? spreadPP(primaryPct, s.changePct) : null })),
    };
  }

  // ---- event reactions (session-relative, each event against its own base)
  const compared = x.comparedEvents.map((ev) => {
    const tr = eventTrajectory(ev, x.eventDaily, x.eventCal, x.ecWindow);
    const rs = reactionSummary(ev, x.eventDaily, x.eventCal);
    const common = { id: ev.id, type: ev.type, date: ev.date, timing: ev.timing, source: ev.source };
    if (!tr.ok) {
      return { ...common, status: 'unavailable' as const, detail: tr.detail, baseDay: null, reactDay: null, baseClose: null, day0Pct: null, gapPct: null, reaction: [], missingSessions: 0, incomplete: false };
    }
    return {
      ...common,
      status: 'ok' as const,
      detail: tr.note ?? null,
      baseDay: isoDate(tr.baseDay),
      reactDay: isoDate(tr.reactDay),
      baseClose: tr.baseClose,
      day0Pct: fin(rs?.day0),
      gapPct: fin(rs?.gap),
      reaction: tr.points.map((p) => ({ k: p.k, day: isoDate(p.day), pct: fin(p.pct), future: p.future })),
      missingSessions: tr.missing,
      incomplete: tr.incomplete,
    };
  });

  const inst = x.instrument;
  const caps = x.capabilities;
  const result: TideAnalytics = {
    schema: ANALYTICS_SCHEMA,
    version: ANALYTICS_VERSION,
    generatedAt: x.now,
    units: {
      time: daily ? 'trading-date key: Date.UTC(y, m-1, d) of the exchange-local date; not an instant' : 'UtcMillis: bar OPEN instant',
      percent: 'percent (5 = +5 %)',
      percentagePoints: 'percentage points',
      price: inst?.currency ?? 'quote currency of the source',
      volume: 'shares/units as reported by the source; null = unknown, never 0',
    },
    series: {
      symbol: x.symbol,
      interval: x.interval,
      instrument: inst ? { symbol: inst.symbol, name: inst.name, exchange: inst.exchange, currency: inst.currency, kind: inst.kind } : null,
      timezone: x.cal.timezone,
      timePrecision: daily ? 'trading-date' : 'utc-instant',
      provenance: caps ? { source: caps.id, label: caps.label, attribution: caps.attribution } : { source: 'host', label: 'host-supplied data', attribution: null },
    },
    status: { ...x.status },
    coverage: {
      bars: bars.length,
      loadedFrom: opt(bars[0]?.t),
      loadedTo: opt(last?.t),
      earliestReached: x.earliestReached,
      provisionalBars: provisional,
      lastOfficial: opt(lastOfficial),
      gaps: gaps.slice(0, MAX_GAPS),
      gapsTotal: gaps.length,
    },
    view,
    range,
    comparison,
    events: { openEventId: x.openEventId, window: { ...x.ecWindow }, compared },
  };
  return deepFreeze(result);
}

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o as Record<string, unknown>)) deepFreeze(v);
  }
  return o;
}
