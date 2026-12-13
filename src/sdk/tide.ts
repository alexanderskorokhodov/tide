/**
 * TideChart — one embeddable chart instance. Orchestrates the pure core (series, scales,
 * normalization, event alignment), the data runtime (history paging, live stream,
 * reconciliation with generation guards), the Canvas renderer, interaction and persistence.
 * Integrators never see this class: they get the `Tide` facade from createTide().
 */
import type { Bar, ChartType, EventType, Instrument, Interval, MarketEvent, PriceObservation, TransportState, DataState, GapRecord } from '../core/types';
import { EVENT_TYPES } from '../core/types';
import { INTERVALS } from '../core/types';
import { SessionCalendar, extendWithHistory, type CalendarSpec } from '../core/calendar';
import { SeriesStore, indexAtOrBefore, indexOfTime, lowerBound } from '../core/series';
import { createSeriesStore } from '../core/receiptBars';
import { gapsFor, isReceiptInterval, liveOnlyHistory, receiptDiagnostics } from './secondBars';
import { TimeScale } from '../core/timeScale';
import { PriceScale, panPriceRange, zoomPriceRange, type ManualPriceRange } from '../core/priceScale';
import { DEFAULT_STALE_AFTER_MS, presentMarketDataStatus, sameStatus, type MarketDataStatusView } from '../view/dataStatus';
import { DiagnosticsPanel } from './diagnosticsPanel';
import { INTERVAL_LABEL, barDay, bucketOf, isIntraday, barsPerSession, closeInstant } from '../core/timeframes';
import { resolveBarAt, resolveRange } from '../core/dataPresence';
import { commonBase, lastClosedBar, makeAnchor, pctChange, resolveAnchor, spreadPP, valueAt, type AnchorSpec } from '../core/normalize';
import { alignEvent, epsSurprise, eventTrajectory, previousEvents, type Trajectory } from '../core/events';
import { ENGINE_DEFAULTS, eventMetrics, matchSimilar, matchStatement, type MetricsResult } from '../core/eventEngine';
import { defaultSnapshot, parseSnapshot, type TideSnapshot, type ViewportSnapshot } from '../core/snapshot';
import { dateKey, isoDate, localDateKey } from '../core/time';
import { DataError, type DataSource, type EventsResponse, type InstrumentMatch, type HistoryRequest, type HistoryResponse, type StreamMessage } from '../data/source';
import { SnapshotStore } from '../persistence/store';
import { safeLocalStorage } from '../persistence/browserStorage';
import { ResourceTracker } from './resources';
import { SymbolSearch } from './components/symbolSearch';
import { EventCard, type EventCardModel } from './components/eventCard';
import { EventComparePanel, type EventCompareModel } from './components/eventCompare';
import { buildEventsMenu } from './components/eventsMenu';
import { readTheme, type ThemeColors } from '../render/theme';
import { makeFormatters } from './format';
import { createI18n, type I18n, type Translate } from './i18n';
import { browserLanguages } from '../platform/locale';
import { TYPE_LETTER, describeEvent, describeSimilar, explainMetrics, type EventStory } from './eventStory';
import type { Formatters } from '../view/model';
import { ianaZone } from '../platform/zone';
import {
  autoscale,
  computeLayout,
  priceAxisWidth,
  type ChartFrame,
  type EventMark,
  type GapMark,
  type Layout,
  type SeriesLine,
} from '../render/chartRenderer';
import { Canvas2DChartRenderer, type Canvas2DFrame } from '../render/canvas2dRenderer';
import { continuousWith } from '../application/runtime/historyCache';
import { historyRuntimeFor, type HistoryRuntime } from './dataRuntime';
import { LoadTimer } from './loadTiming';
import { buildAnalytics, type TideAnalytics } from './analytics';
import { SignalRuntime, type SignalsState } from './signals';
import { StudiesPanel } from './studiesPanel';
import type { SetRulesResult } from '../core/signals';
import { DurationRing, LAYERS, LayerInvalidator, geometryKey, type InvalidationCause, type LayerId } from '../view/renderer';
import { drawSparkline, type EventSeries } from '../render/eventChart';
import { drawOverview, type OverviewGeom } from '../render/overview';
import { attachGestures } from '../interaction/gestures';
import { h, add, clear, setText, isEditable } from '../ui/dom';
import type { DataPresenceReason, DataStatus, TideDiagnostics, TideEventMap, TideEventName, TideOptions } from './types';


/** A session calendar with zone rules from the platform adapter (composition root wiring). */
/** Which event a shared marker shows first. */
const TYPE_PRIORITY: readonly EventType[] = ['earnings', 'split', 'dividend', 'analyst', 'filing', 'insider', 'press'];

/** Benchmark for market-adjusted event reactions. */
const BENCHMARK = 'SPY';

const calendarOf = (spec: CalendarSpec): SessionCalendar => new SessionCalendar(spec, ianaZone(spec.timezone));
const UTC_24x7: CalendarSpec = {
  id: 'UTC-24x7',
  timezone: 'UTC',
  open: '00:00',
  close: '24:00',
  weekend: [],
  holidays: [],
  validFrom: '1970-01-01',
  validTo: '2100-12-31',
};

const PAGE = 400;
/** Fade-in duration of a just-loaded history page (ms). */
const FADE_MS = 260;
const SERIES_STYLE: { dash: number[]; marker: SeriesLine['marker'] }[] = [
  { dash: [], marker: 'circle' },
  { dash: [7, 4], marker: 'square' },
  { dash: [2, 3], marker: 'triangle' },
  { dash: [10, 3, 2, 3], marker: 'diamond' },
];
const MAX_VIEW_HISTORY = 20;

let instanceSeq = 0;

interface Notice {
  id: string;
  text: string;
  tone: 'info' | 'warn' | 'error';
  actions?: { label: string; run: () => void }[];
  /** Transient: dismissed after this long (only if the same text is still shown). */
  ttlMs?: number;
}

interface Crosshair {
  index: number;
  y: number | null;
  pinned: boolean;
}

interface AnchorState {
  ok: boolean;
  barT: number | null;
  bases: number[];
  shifted: boolean;
  detail?: string;
  /** Per series ([0] = primary): bar key of an as-of base (market closed at the base instant), else null. */
  asOf?: (number | null)[];
  /** Symbols `bases`/`asOf` belong to ([0] = primary); a comparison still loading is not among them. */
  symbols?: string[];
}

export class TideChart {
  readonly id = ++instanceSeq;
  private readonly opts: TideOptions;
  private readonly res = new ResourceTracker();
  private readonly source: DataSource | null;
  /** Bounded history cache + coalescing loader shared by every instance on the same source. */
  private readonly runtime: HistoryRuntime | null;
  /** Aborted when the context generation changes (symbol / interval / restore / destroy). */
  private genAbort = new AbortController();
  private readonly store: SnapshotStore | null;
  private readonly listeners = new Map<TideEventName, Set<(p: never) => void>>();
  private destroyed = false;
  /** Signal Engine glue (ADR-0013): fed from handlePrice, drawn on the indicators layer. */
  private readonly signals = new SignalRuntime((o) => {
    this.emit('signal', o);
    if (o.symbol === this.symbol) {
      this.inv.mark('annotations');
      this.schedule();
    }
  });

  /** Indicators & appearance profile (Tide Extensions): settings UI, computations, persisted look. */
  private readonly studiesUi: StudiesPanel;

  // ---- research context (serializable)
  private symbol: string;
  private interval: Interval;
  private chartType: ChartType = 'candles';
  private anchor: AnchorSpec | null = null;
  private compareSymbols: string[] = [];
  private scale: 'percent' | 'price' = 'percent';
  private eventsEnabled = false;
  private openEventId: string | null = null;
  private ecIds: string[] = [];
  private ecWindow = { pre: -1, post: 3 };
  private ecOpen = false;
  private eventTypes: EventType[] = ['earnings', 'dividend', 'split', 'press'];
  private panels = { volume: true, overview: true };
  private revision = 0;

  // ---- runtime data
  private cal: SessionCalendar;
  private instruments: Instrument[] = [];
  private primary: SeriesStore;
  private compare = new Map<string, SeriesStore>();
  private events: MarketEvent[] = [];
  private hostEvents: MarketEvent[] | null = null;
  private eventDaily: SeriesStore | null = null;
  /** Daily benchmark for market-adjusted reactions (SPY), null when not applicable. */
  private benchDaily: SeriesStore | null = null;
  private benchSymbol: string | null = null;
  private eventIssues: EventsResponse['issues'] = [];
  private eventContext: EventsResponse['context'] = {};
  private metricsCache = new Map<string, MetricsResult>();
  /** Calendar for event alignment: the source calendar, extended back with sessions seen in daily history. */
  private eventCalendar: SessionCalendar | null = null;
  /** Session calendars of compared symbols (closed-market as-of base), keyed by symbol + calendar id. */
  private readonly cmpCalendars = new Map<string, SessionCalendar>();
  /** The stream broke (offline / retrying) and has not been open since. */
  private netBroken = false;
  /** Last closed-market base explanation shown (not repeated on every data change). */
  private lastClosedNote: string | null = null;
  /** Last time the chart showed another time than asked for, and why (ADR-0018). */
  private lastPresence: TideEventMap['dataPresence'] | null = null;
  private metricsKey = '';
  private gaps: GapRecord[] = [];
  private repaired: { from: number; to: number; count: number }[] = [];
  private anchorState: AnchorState | null = null;
  private gen = 0;
  private eventsGen = 0;
  private liveOffs: (() => void)[] = [];
  private loadingMore = false;
  /** Automatic reloads after a quota wait (rate_limit), reset by a successful load. */
  private quotaRetries = 0;
  private quotaRetryTimer = -1;
  private loadMoreBlockedUntil = 0;
  private reconcileFrom: number | null = null;
  private reconcileTimer = -1;
  private reconcileAttempts = 0;
  private staleIgnored = 0;
  private transport: TransportState = 'idle';
  private dataState: DataState = 'empty';
  private market: 'open' | 'closed' | 'unknown' = 'unknown';
  private asOf: number | null = null;
  private lastUpdateAt: number | null = null;
  /** Wall clock of the latest stream (re)open: silence for Live → Delayed is measured from it too. */
  private streamOpenedAt: number | null = null;
  /** Last semantic status rendered/emitted (presentation projection, ADR-0017). */
  private statusView: MarketDataStatusView | null = null;
  /** Developer Diagnostics Mode panel (`diagnostics: true`), else null. */
  private diagPanel: DiagnosticsPanel | null = null;
  /** Manual price range from the price axis (drag / wheel); null = autoscale. */
  private manualPrice: ManualPriceRange = null;
  /** Series/mode the manual range belongs to: any change of units returns to autoscale. */
  private manualPriceKey = '';
  private reconciledUntil: number | null = null;
  private errors: { at: number; kind: string; message: string }[] = [];
  private readyEmitted = false;

  // ---- view state (not persisted per pixel)
  private readonly ts = new TimeScale();
  private readonly ps = new PriceScale();
  private followLive = true;
  private crosshair: Crosshair | null = null;
  private pickingAnchor = false;
  private viewHistory: { interval: Interval; vp: ViewportSnapshot }[] = [];
  private notices: Notice[] = [];
  private width = 0;
  private height = 0;
  private dpr = 1;
  private layout: Layout = computeLayout(0, 0, true, false);
  private theme!: ThemeColors;
  private fmt: Formatters;
  /** UI language + formatting locale (ADR-0016), fixed for the instance's lifetime. */
  private readonly i18n: I18n;
  private readonly t: Translate;
  private renders = 0;
  private overlayRenders = 0;
  /** TTFS/TTFF instrumentation (ADR-0012): `tide:*` User Timing marks + diagnostics().timing. */
  private readonly loadTimer = new LoadTimer(this.id);
  /** Comparisons of the current generation whose first page has not been merged yet (ADR-0012 S3). */
  private pendingCompare = new Set<string>();
  /** Per-layer invalidation (Renderer Contract); nothing pending = no frame is scheduled. */
  private readonly inv = new LayerInvalidator();
  private renderer!: Canvas2DChartRenderer;
  private lastGeometry = '';
  private readonly layerTiming = Object.fromEntries(LAYERS.map((l) => [l, new DurationRing()])) as Record<LayerId, DurationRing>;
  private readonly frameTiming = new DurationRing();
  private partialFrames = 0;
  /** Legacy flag: "plot content changed" → all chart layers. Prefer `inv.mark(cause)`. */
  private set dirtyBase(v: boolean) {
    if (v) this.inv.mark('data');
  }
  /** Legacy flag: "pointer/crosshair changed" → crosshair layer only. */
  private set dirtyOverlay(v: boolean) {
    if (v) this.inv.mark('pointer');
  }
  private dirtyUi = false;
  private frameId = -1;
  private saveTimer = -1;
  private rangeTimer = -1;
  private overviewGeom: OverviewGeom | null = null;

  // ---- DOM
  private readonly root: HTMLElement;
  private readonly el: Record<string, HTMLElement> = {};
  /** Instrument search (only when the source can search). */
  private searchUi: SymbolSearch | null = null;
  /** Fade-in of a just-prepended history page: bars older than `beforeT`, since `start` (ms). */
  private fade: { beforeT: number; start: number } | null = null;
  /** Consecutive failed history pages (the first one is retried silently). */
  private pageFailures = 0;
  /** Events of the current symbol are being fetched (the menu says so instead of showing counts). */
  private eventsLoading = false;
  /** Layer surfaces, bottom → top: series, indicators, scales, crosshair (`overlay` also takes input). */
  private readonly base: HTMLCanvasElement;
  private readonly indicatorsCanvas: HTMLCanvasElement;
  private readonly scalesCanvas: HTMLCanvasElement;
  private readonly overlay: HTMLCanvasElement;
  private readonly ovCanvas: HTMLCanvasElement;
  /** Widget components (src/sdk/components): event card and historical-reactions panel. */
  private card!: EventCard;
  private ecPanel!: EventComparePanel;

  constructor(container: HTMLElement, opts: TideOptions) {
    this.opts = opts;
    this.source = opts.dataSource ?? null;
    this.runtime = this.source && opts.historyCache !== false ? historyRuntimeFor(this.source, opts.historyCache ?? {}) : null;
    this.store = opts.persistence ? new SnapshotStore(opts.persistence.key, opts.persistence.storage ?? safeLocalStorage(), () => Date.now()) : null;
    this.i18n = createI18n({ locale: opts.locale, messages: opts.messages, browserLanguages: browserLanguages() });
    this.t = this.i18n.t;
    this.fmt = makeFormatters(this.i18n.formatLocale, 'UTC', this.t);

    // ---- restore order: host-forced context > restored compatible state > defaults
    const initialSymbol = opts.symbol ?? opts.instruments?.[0]?.symbol ?? 'AAPL';
    let snap = defaultSnapshot(initialSymbol, opts.interval ?? '1day');
    let restoredNote: TideEventMap['persistence'] | null = null;
    if (this.store) {
      const r = this.store.load();
      if (r.status === 'ok') {
        snap = r.snapshot;
        restoredNote = { status: 'restored', bytes: r.bytes };
      } else if (r.status === 'empty') restoredNote = { status: 'empty' };
      else restoredNote = { status: r.status, detail: r.detail };
    }
    if (opts.force?.symbol && opts.force.symbol !== snap.symbol) {
      snap = { ...defaultSnapshot(opts.force.symbol, snap.interval), panels: snap.panels };
    }
    if (opts.force?.interval) snap.interval = opts.force.interval;
    this.symbol = snap.symbol;
    this.interval = snap.interval;
    this.applySnapshotFields(snap);
    this.cal = calendarOf(this.source ? this.source.calendar(this.symbol) : (opts.calendar ?? UTC_24x7));
    this.fmt = makeFormatters(this.i18n.formatLocale, this.cal.timezone, this.t);
    this.primary = createSeriesStore(this.symbol, this.interval);

    // ---- DOM
    this.root = h('div', { class: 'tide', 'data-theme': opts.theme ?? 'auto' });
    this.base = h('canvas', { class: 'tide-canvas', 'aria-hidden': 'true', 'data-layer': 'series' });
    this.indicatorsCanvas = h('canvas', { class: 'tide-canvas', 'aria-hidden': 'true', 'data-layer': 'indicators' });
    this.scalesCanvas = h('canvas', { class: 'tide-canvas', 'aria-hidden': 'true', 'data-layer': 'scales' });
    this.overlay = h('canvas', { class: 'tide-canvas tide-overlay', 'aria-hidden': 'true', 'data-layer': 'crosshair' });
    this.renderer = new Canvas2DChartRenderer({ series: this.base, indicators: this.indicatorsCanvas, scales: this.scalesCanvas, crosshair: this.overlay });
    this.ovCanvas = h('canvas', { class: 'tide-ov-canvas', 'aria-hidden': 'true' });
    this.buildDom();
    container.append(this.root);
    this.studiesUi = new StudiesPanel({
      t: this.t,
      root: this.root,
      storage: opts.persistence ? (opts.persistence.storage ?? safeLocalStorage()) : null,
      storageKey: opts.persistence ? opts.persistence.key : null,
      chartType: () => (this.chartType === 'line' ? 'line' : 'candles'),
      setChartType: (t) => this.setChartType(t),
      setTheme: (m) => this.setTheme(m),
      refreshTheme: () => this.refreshTheme(),
      percentMode: () => this.mode() === 'percent',
      changed: () => {
        this.inv.mark('data');
        this.dirtyUi = true;
        this.schedule();
      },
      rerender: () => {
        if (this.popoverKind === 'studies' || this.popoverKind === 'more') this.renderPopover();
      },
    });
    this.studiesUi.syncColors();
    this.studiesUi.start();
    this.theme = readTheme(this.root);
    this.dpr = window.devicePixelRatio || 1;
    // web fonts (Montserrat, Roboto Mono) may arrive after the first frame: canvas text and the
    // measured axis width must be redrawn with them once they load
    document.fonts?.ready.then(() => {
      if (this.root.isConnected) this.refreshTheme();
    });

    this.attachPlatform();
    // Live → Delayed needs a clock: re-evaluate the status while nothing else happens (ADR-0017)
    this.res.interval(() => this.tickStatus(), this.diagPanel ? 1000 : 15_000);
    if (restoredNote) {
      const n = restoredNote;
      queueMicrotask(() => this.emit('persistence', n));
      if (n.status === 'corrupted' || n.status === 'unavailable') this.notify({ id: 'persist', tone: 'warn', text: this.t(n.status === 'corrupted' ? 'notice.persistCorrupted' : 'notice.persistUnavailable') });
    }
    void this.init(snap.viewport);
  }

  // =================================================================== public API (via facade)
  on<K extends TideEventName>(event: K, fn: (p: TideEventMap[K]) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(fn as (p: never) => void);
    return () => set!.delete(fn as (p: never) => void);
  }

  setSeries(symbol: string, interval?: Interval): void {
    if (this.destroyed) return;
    const changed = symbol !== this.symbol;
    if (changed) {
      this.symbol = symbol;
      this.anchor = null;
      this.compareSymbols = this.compareSymbols.filter((s) => s !== symbol);
      this.openEventId = null;
      this.ecIds = [];
      this.ecOpen = false;
      this.hostEvents = null;
      // the previous instrument's events leave with it (markers, menu counts, metrics)
      this.events = [];
      this.eventIssues = [];
      this.eventContext = {};
      this.metricsCache.clear();
      this.eventsLoading = this.eventsEnabled;
      this.useCalendarOf(symbol);
      this.emit('instrumentChange', { symbol });
    }
    if (interval && interval !== this.interval) {
      this.setTimeframe(interval);
      return;
    }
    if (this.source) void this.loadSeries({ mode: 'live', bars: this.defaultBars() });
    this.commit();
  }

  setTimeframe(interval: Interval): void {
    if (this.destroyed || !INTERVALS.includes(interval)) return;
    if (interval === this.interval && this.primary.length) return;
    const vp = this.currentViewport();
    const from = this.interval;
    this.pushViewHistory();
    this.interval = interval;
    this.emit('timeframeChange', { interval });
    let next: ViewportSnapshot | null = null;
    if (vp?.mode === 'range') next = convertRange(vp, from, interval, this.cal);
    else if (vp?.mode === 'live') {
      const bars = Math.round((vp.bars * barsPerSession(interval)) / barsPerSession(from));
      next = { mode: 'live', bars: Math.max(30, Math.min(PAGE - 20, bars)) };
    }
    if (this.source) void this.loadSeries(next);
    else {
      this.primary = createSeriesStore(this.symbol, interval);
      this.invalidate();
    }
    this.commit();
  }

  setChartType(t: ChartType): void {
    this.chartType = t;
    this.commit();
    this.invalidateLayers('style');
  }

  setAnchorTime(time: number | null): void {
    if (time === null) {
      this.anchor = null;
      this.pickingAnchor = false;
      this.resolveAnchorState();
      this.commit();
      return;
    }
    const bars = this.primary.bars;
    if (isReceiptInterval(this.interval)) {
      const i = indexAtOrBefore(bars, time);
      if (i >= 0) this.setAnchorAtIndex(i);
      return;
    }
    // ADR-0018: a closed market at `time` → its last close (the observable price then); data
    // missing while the market was open → the base is NOT shifted silently, the earlier close is offered
    const p = resolveBarAt(bars, time, this.interval, this.cal);
    if (p.kind === 'exact') {
      this.dismiss('presence-anchor');
      this.setAnchorAtIndex(p.index);
    } else if (p.kind === 'market-closed') {
      this.setAnchorAtIndex(p.index);
      this.reportPresence('anchor', time, p.barT, 'market-closed', null);
    } else if (p.kind === 'not-loaded' && p.side === 'before' && !this.primary.earliestReached) {
      const gen = this.gen;
      void this.ensureCovered(time, gen).then(() => {
        if (gen === this.gen && this.primary.length && this.primary.bars[0].t <= time) this.setAnchorTime(time);
      });
    } else if (p.kind === 'unknown-session') {
      if (p.earlierIndex < 0) return;
      this.setAnchorAtIndex(p.earlierIndex);
      this.reportPresence('anchor', time, bars[p.earlierIndex].t, 'unknown-session', null);
    } else if (p.kind === 'missing' || (p.kind === 'not-loaded' && p.side === 'after')) {
      const j = p.kind === 'missing' ? p.earlierIndex : bars.length - 1;
      const offered = j >= 0 ? bars[j].t : null;
      this.reportPresence('anchor', time, offered, 'missing', p.expectedT, offered === null ? undefined : { label: this.t('notice.useClose', { time: this.closeLabel(offered) }), run: () => this.setAnchorTime(offered) });
    }
  }

  setEvents(events: MarketEvent[]): void {
    this.hostEvents = events.filter((e) => e && EVENT_TYPES.includes(e.type) && /^\d{4}-\d{2}-\d{2}$/.test(e.date));
    this.events = this.hostEvents.filter((e) => e.symbol === this.symbol);
    if (this.eventsEnabled) void this.loadEventDaily();
    this.invalidate();
  }

  setComparisonSymbols(symbols: string[]): void {
    const next = [...new Set(symbols)].filter((s) => s !== this.symbol).slice(0, 3);
    this.compareSymbols = next;
    this.emit('comparisonChange', { symbols: next });
    if (next.length && !this.anchor) this.startAnchorPick();
    if (this.source) void this.reloadCompare();
    this.resolveAnchorState();
    this.commit();
    this.invalidate();
  }

  setEventComparison(ids: string[]): void {
    const known = new Set(this.events.map((e) => e.id));
    this.ecIds = ids.filter((i) => known.has(i)).slice(0, 4);
    this.ecOpen = this.ecIds.length > 0;
    if (this.ecOpen && !this.eventsEnabled) this.toggleEvents(true);
    this.emitEc();
    this.commit();
    this.invalidate();
  }

  setHistory(bars: Bar[], spec?: { symbol?: string; interval?: Interval }): void {
    if (this.destroyed) return;
    if (this.source) {
      this.recordError('ownership', 'setHistory ignored: data belongs to dataSource (manual input is not mixed with automatic ingestion).');
      return;
    }
    if (spec?.symbol) this.symbol = spec.symbol;
    if (spec?.interval) this.interval = spec.interval;
    this.gen++;
    this.primary = createSeriesStore(this.symbol, this.interval);
    this.primary.mergeHistory(bars, true);
    this.primary.earliestReached = true;
    this.loadTimer.begin(this.gen, this.symbol, this.interval);
    this.loadTimer.arrived(this.gen, 'host');
    this.afterDataChange();
    this.setLiveView(this.defaultBars());
    this.dataState = 'history';
    this.transport = 'idle';
    this.resolveAnchorState();
    this.emitData();
    if (!this.readyEmitted) {
      this.readyEmitted = true;
      this.emit('ready', { symbol: this.symbol, interval: this.interval });
    }
    this.invalidate();
  }

  pushLiveUpdate(u: PriceObservation | (Bar & { symbol?: string })): void {
    if (this.destroyed) return;
    if (this.source) {
      this.recordError('ownership', 'pushLiveUpdate ignored: the stream belongs to dataSource.');
      return;
    }
    if ('price' in u) {
      this.handlePrice(this.primary, u);
    } else {
      const len = this.primary.length;
      this.primary.upsertBar(u, !u.provisional);
      if (this.primary.length > len && this.followLive) this.ts.shift(this.primary.length - len);
      this.lastUpdateAt = Date.now();
      this.afterDataChange();
    }
    this.dataState = 'forming';
    // layers were invalidated by the update itself (tail / data); only the chrome is left
    this.dirtyUi = true;
    this.schedule();
  }

  getSnapshot(): TideSnapshot {
    return {
      schema: 'tide-context',
      version: 1,
      revision: this.revision,
      savedAt: Date.now(),
      symbol: this.symbol,
      interval: this.interval,
      chartType: this.chartType,
      viewport: this.currentViewport(),
      anchor: this.anchor ? { ...this.anchor } : null,
      comparison: this.compareSymbols.length ? { symbols: [...this.compareSymbols] } : null,
      scale: this.scale,
      events: {
        enabled: this.eventsEnabled,
        openEventId: this.openEventId,
        compareIds: [...this.ecIds],
        window: { ...this.ecWindow },
        panelOpen: this.ecOpen,
        types: [...this.eventTypes],
      },
      panels: { ...this.panels },
      dataAsOf: this.asOf,
    };
  }

  restoreSnapshot(input: unknown): { ok: boolean; reason?: string } {
    const snap = parseSnapshot(input);
    if (!snap) return { ok: false, reason: 'invalid snapshot (schema/version/shape)' };
    const symbolChanged = snap.symbol !== this.symbol;
    this.symbol = snap.symbol;
    this.interval = snap.interval;
    this.applySnapshotFields(snap);
    if (symbolChanged) this.useCalendarOf(this.symbol);
    this.syncChrome();
    if (this.source) void this.loadSeries(snap.viewport);
    this.commit();
    return { ok: true };
  }

  resize(width?: number, height?: number): void {
    if (this.destroyed) return;
    const r = this.el.stage.getBoundingClientRect();
    this.applySize(width ?? r.width, height ?? r.height);
  }

  diagnostics(): TideDiagnostics {
    const compareBars: Record<string, number> = {};
    for (const [s, st] of this.compare) compareBars[s] = st.length;
    const counts = this.res.counts();
    return {
      instanceId: this.id,
      destroyed: this.destroyed,
      symbol: this.symbol,
      interval: this.interval,
      bars: this.primary.length,
      compareBars,
      eventDailyBars: this.eventDaily?.length ?? 0,
      instanceSubscriptions: counts.subscriptions,
      sourceSubscriptions: this.source ? this.source.activeSubscriptions() : null,
      transport: this.transport,
      dataState: this.dataState,
      lastUpdateAt: this.lastUpdateAt,
      stateBytes: this.store?.lastBytes ?? JSON.stringify(this.getSnapshot()).length,
      stateWrites: this.store?.writes ?? 0,
      renders: this.renders,
      overlayRenders: this.overlayRenders,
      errors: [...this.errors],
      resources: counts,
      duplicatesIgnored: this.primary.duplicatesIgnored,
      lateObservations: this.primary.lateObservations,
      staleResponsesIgnored: this.staleIgnored,
      gaps: this.gaps.length,
      presence: this.lastPresence,
      secondBars: receiptDiagnostics(this.primary),
      generation: this.gen,
      updates: { ...this.primary.outcomes },
      render: this.renderDiagnostics(),
      history: this.runtime ? { cache: this.runtime.cache.stats(), loader: this.runtime.loader.stats() } : null,
      timing: this.loadTimer.snapshot(),
    };
  }

  /** Read-only analytical projection for hosts and agents (see ./analytics.ts). */
  analytics(): TideAnalytics {
    const ecEvents = this.ecIds.map((id) => this.events.find((e) => e.id === id)).filter((e): e is MarketEvent => Boolean(e));
    return buildAnalytics({
      now: Date.now(),
      symbol: this.symbol,
      interval: this.interval,
      instrument: this.instruments.find((i) => i.symbol === this.symbol) ?? null,
      cal: this.cal,
      capabilities: this.source?.capabilities() ?? null,
      status: this.status(),
      bars: this.primary.bars,
      earliestReached: this.primary.earliestReached,
      gaps: this.gaps,
      repaired: this.repaired,
      visible: this.primary.length && this.width > 0 ? this.ts.visibleRange() : null,
      followLive: this.followLive,
      anchor: this.anchor,
      anchorState: this.anchorState,
      compare: this.compareSymbols.map((s) => ({ symbol: s, bars: this.compare.get(s)?.bars ?? [] })),
      openEventId: this.openEventId,
      ecWindow: this.ecWindow,
      comparedEvents: ecEvents,
      eventDaily: this.eventDaily?.bars ?? [],
      eventCal: this.evCal(),
    });
  }

  /** Signal Engine (ADR-0013): replace the rule set; markers are redrawn from the remaining history. */
  setSignalRules(rules: readonly unknown[]): SetRulesResult {
    const res = this.signals.setRules(rules);
    this.inv.mark('annotations');
    this.schedule();
    return res;
  }

  signalsState(): SignalsState {
    return this.signals.state(this.destroyed ? [] : [this.symbol, ...this.compareSymbols]);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.signals.clear();
    this.saveNow();
    this.stashToCache();
    this.fade = null;
    this.destroyed = true;
    this.genAbort.abort();
    this.gen++;
    this.eventsGen++;
    this.liveOffs = [];
    this.res.dispose();
    this.renderer.dispose();
    this.root.remove();
    this.emit('destroy', {});
    this.listeners.clear();
    this.compare.clear();
    this.primary = createSeriesStore(this.symbol, this.interval);
    this.eventDaily = null;
    this.benchDaily = null;
    this.benchSymbol = null;
    this.eventCalendar = null;
    this.metricsCache.clear();
  }

  // =================================================================== init & data runtime
  private async init(vp: ViewportSnapshot | null): Promise<void> {
    if (!this.source) {
      this.instruments = this.opts.instruments ?? [];
      this.syncChrome();
      this.dataState = 'empty';
      this.invalidate();
      return;
    }
    const ac = this.res.request();
    try {
      this.instruments = await this.source.instruments();
    } catch (e) {
      this.recordError('instruments', (e as Error).message);
    } finally {
      this.res.done(ac);
    }
    if (this.destroyed) return;
    // instruments found by search earlier (kept in the snapshot) are looked up again
    await this.resolveMissing([this.symbol, ...this.compareSymbols]);
    if (this.destroyed) return;
    if (!this.instruments.some((i) => i.symbol === this.symbol) && this.instruments.length) {
      this.notify({ id: 'sym', tone: 'warn', text: this.t('notice.symbolUnavailable', { saved: this.symbol, opened: this.instruments[0].symbol }) });
      this.symbol = this.instruments[0].symbol;
      this.useCalendarOf(this.symbol);
      this.anchor = null;
      vp = null;
    }
    // restored comparison symbols must exist in this source as well
    if (this.instruments.length) {
      const known = new Set(this.instruments.map((i) => i.symbol));
      const dropped = this.compareSymbols.filter((s) => !known.has(s));
      if (dropped.length) {
        this.compareSymbols = this.compareSymbols.filter((s) => known.has(s));
        this.notify({ id: 'cmp-drop', tone: 'info', text: this.t('notice.compareDropped', { symbols: dropped.join(', ') }) });
        this.commit();
      }
    }
    this.syncChrome();
    await this.loadSeries(vp);
  }

  private async fetch(symbol: string, interval: Interval, req: { endBefore?: number; range?: { from: number; to: number } }): Promise<HistoryResponse> {
    // receipt intervals (ADR-0015) have no history anywhere: answer locally, send nothing
    if (isReceiptInterval(interval)) return liveOnlyHistory(Date.now());
    const ac = this.res.request();
    // every request belongs to the current context generation: switching symbol/interval aborts it
    const genSignal = this.genAbort.signal;
    const relay = () => ac.abort();
    if (genSignal.aborted) ac.abort();
    else genSignal.addEventListener('abort', relay, { once: true });
    try {
      // the series on screen answers the user's action; older pages, comparisons and
      // reconciliation can wait for spare quota (the source decides what that means)
      // an older page of the series on screen is what the user is scrolling towards: interactive too
      const priority = symbol === this.symbol && !req.range ? 'interactive' : 'background';
      const full = { symbol, interval, limit: PAGE, priority, ...req } as const;
      return await (this.runtime ? this.runtime.loader.load(full, ac.signal) : this.source!.loadHistory(full, ac.signal));
    } finally {
      genSignal.removeEventListener('abort', relay);
      this.res.done(ac);
    }
  }

  /** New context generation: cancels in-flight requests of the previous one (their late answers are ignored anyway). */
  private beginGeneration(): number {
    this.fade = null;
    this.genAbort.abort();
    this.genAbort = new AbortController();
    return ++this.gen;
  }

  /** Keep the official bars of the outgoing series in the bounded cache (switching back is instant). */
  private stashToCache(): void {
    const cache = this.runtime?.cache;
    if (!cache) return;
    for (const st of [this.primary, ...this.compare.values()]) {
      if (st.length) cache.put(st.symbol, st.interval, { bars: st.bars, earliestReached: st.earliestReached });
    }
  }

  /** (Re)load the primary series and comparisons. Late responses of older generations are ignored. */
  private async loadSeries(vp: ViewportSnapshot | null): Promise<void> {
    if (!this.source || this.destroyed) return;
    this.stashToCache();
    const gen = this.beginGeneration();
    this.loadTimer.begin(gen, this.symbol, this.interval);
    for (const off of this.liveOffs) off();
    this.liveOffs = [];
    this.res.clearTimeout(this.reconcileTimer);
    this.reconcileFrom = null;
    this.primary = createSeriesStore(this.symbol, this.interval);
    this.compare = new Map(this.compareSymbols.map((s) => [s, createSeriesStore(s, this.interval)]));
    this.gaps = [];
    this.repaired = [];
    this.crosshair = null;
    this.dataState = 'loading';
    this.dismiss('load-error');
    this.dismiss('range');
    // paging state belongs to the previous series: a page still in flight for it must not block this one
    this.loadingMore = false;
    this.pageFailures = 0;
    this.loadMoreBlockedUntil = 0;
    this.dismiss('page');
    if (isReceiptInterval(this.interval)) {
      // ADR-0018: on a closed market no second bar can form; the nearest data is the last session
      // on a source-time interval — offered, not switched to behind the person's back
      if (this.marketClosedNow())
        this.notify({ id: 'second-bars', tone: 'info', text: this.t('secondBars.marketClosed'), actions: [{ label: this.t('secondBars.showLastSession'), run: () => this.setTimeframe('1min') }] });
      else this.notify({ id: 'second-bars', tone: 'info', text: this.t('secondBars.liveOnly') });
    }
    else this.dismiss('second-bars');
    this.syncChrome();
    this.emitData();
    this.invalidate();
    const symbol = this.symbol;
    const interval = this.interval;
    const cache = this.runtime?.cache ?? null;
    const now = this.source.now();
    // ---- stale-while-revalidate: cached OFFICIAL bars are shown at once, labelled `cached` with
    // their as-of; a fresh entry needs no request at all, a stale one is revalidated below.
    const hit = cache?.get(symbol, interval, now) ?? null;
    if (hit) {
      this.primary.mergeHistory(hit.entry.bars, true);
      this.primary.earliestReached = hit.entry.earliestReached;
      this.loadTimer.arrived(gen, 'cache', hit.fresh);
      this.asOf = hit.entry.asOf;
      this.dataState = hit.fresh ? 'history' : 'cached';
      this.afterDataChange();
      if (vp?.mode === 'range') this.setRangeView(vp.from, vp.to);
      else this.setLiveView(vp?.mode === 'live' ? vp.bars : this.defaultBars());
      this.emitData();
      if (!this.readyEmitted) {
        this.readyEmitted = true;
        this.emit('ready', { symbol, interval });
      }
      this.invalidate();
    }
    const cmpHits = new Map(this.compareSymbols.map((s) => [s, cache?.get(s, interval, now) ?? null]));
    // S3 (ADR-0012): compare pages are requested now, in parallel (fetch() gives them background
    // priority), but only the primary is awaited — the first frame never waits for a comparison.
    const cmpSymbols = [...this.compareSymbols];
    this.pendingCompare = new Set(cmpSymbols);
    const cmpLoads = cmpSymbols.map((s) => (cmpHits.get(s)?.fresh ? Promise.resolve(null) : this.fetch(s, interval, {}).catch((e) => e as Error)));
    let resp: HistoryResponse | null = null;
    try {
      const p = hit?.fresh ? null : await this.fetch(symbol, interval, {});
      if (gen !== this.gen) {
        this.staleIgnored++;
        return;
      }
      resp = p;
      if (p) {
        // a latest page that does not reach the cached tail: the bars between were never seen —
        // drop the cache instead of showing "not loaded" as a market gap
        if (hit && !continuousWith(this.primary.bars, p.bars)) this.primary = createSeriesStore(symbol, interval);
        this.keepCrosshairBar(() => this.primary.mergeHistory(p.bars, true));
        this.primary.earliestReached = this.primary.earliestReached || p.earliestReached;
        this.loadTimer.arrived(gen, 'network');
        cache?.put(symbol, interval, { bars: this.primary.bars, earliestReached: this.primary.earliestReached, fetchedAt: p.fetchedAt, asOf: p.asOf });
      }
    } catch (e) {
      if (gen !== this.gen) {
        this.staleIgnored++;
        return;
      }
      if (e instanceof DataError && e.kind === 'aborted') return;
      const msg = (e as Error).message;
      this.recordError('history', msg);
      const text = this.userMessage(e);
      // quota is temporary: keep what is on screen and load again when the source expects room
      // (bounded: after a few tries the user gets an explicit "retry" instead)
      if (e instanceof DataError && e.kind === 'rate_limit' && this.quotaRetries < 5) {
        this.quotaRetries++;
        this.dataState = hit ? 'cached' : 'loading';
        this.notify({ id: 'load-error', tone: 'info', text: hit ? this.t('notice.loadErrorCached', { text, asOf: hit.entry.asOf ? this.fmt.time(hit.entry.asOf) : '' }) : this.t('notice.loadError', { text }) });
        const retryGen = gen;
        this.res.clearTimeout(this.quotaRetryTimer);
        this.quotaRetryTimer = this.res.timeout(() => {
          if (retryGen === this.gen && !this.destroyed) void this.loadSeries(this.currentViewport() ?? vp);
        }, Math.min(70_000, Math.max(2_000, e.retryAfterMs ?? 15_000)));
        this.emitData();
        this.invalidate();
        return;
      }
      if (hit) {
        // keep showing the cached bars, honestly labelled; never pretend they are current
        this.dataState = 'cached';
        this.notify({
          id: 'load-error',
          tone: 'warn',
          text: this.t('notice.loadErrorCached', { text, asOf: hit.entry.asOf ? this.fmt.time(hit.entry.asOf) : '' }),
          actions: [{ label: this.t('common.retry'), run: () => void this.loadSeries(this.currentViewport()) }],
        });
      } else {
        this.dataState = 'error';
        this.notify({
          id: 'load-error',
          tone: 'error',
          text: this.t('notice.loadError', { text }),
          actions: [{ label: this.t('common.retry'), run: () => void this.loadSeries(vp) }],
        });
      }
      this.emitData();
      this.invalidate();
      return;
    }
    this.quotaRetries = 0;
    this.asOf = resp ? resp.asOf : (hit?.entry.asOf ?? this.asOf);
    this.reconciledUntil = lastOfficial(this.primary.bars);
    this.afterDataChange();
    // the cached paint already applied the requested view; keep what the user did since then
    if (hit) vp = this.currentViewport() ?? vp;
    // ---- first show (ADR-0012 S1): draw the primary with what has arrived. Comparisons (S3) and
    // older pages for a restored range or the anchor base (S4) follow without holding this frame.
    if (vp?.mode === 'range') this.setRangeView(vp.from, vp.to);
    else this.setLiveView(vp?.mode === 'live' ? vp.bars : this.defaultBars());
    // S4 paging starts before the anchor is resolved, so one loop owns loadMore at a time:
    // restored range first, then the anchor base (below)
    const rangeCovered = vp?.mode === 'range' ? this.ensureCovered(vp.from, gen) : Promise.resolve();
    // the base is resolved over the series loaded so far; an anchor before the loaded history is
    // reported as "loading" (never re-based silently) and resolved again once the pages land
    this.resolveAnchorState();
    this.dataState = this.market === 'closed' ? 'market_closed' : lastIsProvisional(this.primary.bars) ? 'forming' : 'history';
    // a receipt series starts empty and stays `loading` until the first admitted price (ADR-0015 §3)
    if (isReceiptInterval(interval) && !this.primary.length) this.dataState = 'loading';
    this.subscribeLive(gen);
    void this.settleCompares(gen, interval, cmpSymbols, cmpHits, cmpLoads);
    if (this.eventsEnabled) void this.loadEventDaily();
    this.emitData();
    if (!this.readyEmitted) {
      this.readyEmitted = true;
      this.emit('ready', { symbol: this.symbol, interval: this.interval });
    }
    this.emitRange();
    this.invalidate();
    // ---- restored range (S4): page back until it is covered, then apply it exactly
    await rangeCovered;
    if (gen !== this.gen) return;
    if (vp?.mode === 'range') {
      const range = vp;
      if (this.primary.length && range.to < this.primary.bars[0].t) {
        this.notify({
          id: 'range',
          tone: 'info',
          text: this.t('notice.rangeClamped', { interval: INTERVAL_LABEL[this.interval], from: this.fmt.barTime(this.primary.bars[0].t, this.interval) }),
        });
        this.ts.width = this.layout.plotW;
        this.ts.setVisibleIndices(0, Math.min(this.primary.length - 1, this.defaultBars()));
        this.followLive = false;
      } else this.setRangeView(range.from, range.to);
      this.emitRange();
      this.invalidate();
    }
    // ---- anchor base (S4): page back to it, then resolve the common base again
    if (this.anchor) {
      await this.ensureAnchorCovered(gen);
      if (gen !== this.gen) return;
      this.resolveAnchorState();
    }
  }

  /**
   * S3 of ADR-0012: comparison pages requested by loadSeries are merged as each one arrives, after
   * the primary is already on screen. Until then a comparison is "pending": it takes no part in the
   * common base, so the primary is never normalized against a series that has not loaded yet.
   */
  private async settleCompares(
    gen: number,
    interval: Interval,
    symbols: string[],
    hits: Map<string, ReturnType<HistoryRuntime['cache']['get']>>,
    loads: Promise<HistoryResponse | Error | null>[],
  ): Promise<void> {
    const cache = this.runtime?.cache ?? null;
    await Promise.all(
      loads.map(async (load, k) => {
        const r = await load;
        const sym = symbols[k];
        if (gen !== this.gen || this.destroyed) return void this.staleIgnored++;
        const st = this.compare.get(sym);
        if (st) {
          const ch = hits.get(sym) ?? null;
          if (r instanceof Error) {
            if (ch) st.mergeHistory(ch.entry.bars, true);
            this.notify({ id: `cmp-${sym}`, tone: 'warn', text: this.t('notice.cmpNotUpdated', { symbol: sym, reason: this.userMessage(r), cached: ch ? 1 : '' }) });
          } else if (r === null) {
            if (ch) {
              st.mergeHistory(ch.entry.bars, true);
              st.earliestReached = ch.entry.earliestReached;
            }
          } else {
            if (ch && continuousWith(ch.entry.bars, r.bars)) {
              st.mergeHistory(ch.entry.bars, true);
              st.earliestReached = ch.entry.earliestReached;
            }
            st.mergeHistory(r.bars, true);
            st.earliestReached = st.earliestReached || r.earliestReached;
            cache?.put(sym, interval, { bars: st.bars, earliestReached: st.earliestReached, fetchedAt: r.fetchedAt, asOf: r.asOf });
          }
          // the primary may already have paged back (anchor / restored range): reach its first bar
          let guard = 0;
          while (st.length && this.primary.length && st.bars[0].t > this.primary.bars[0].t && !st.earliestReached && guard++ < 30) {
            try {
              const more = await this.fetch(sym, interval, { endBefore: st.bars[0].t });
              if (gen !== this.gen || this.destroyed) return void this.staleIgnored++;
              st.mergeHistory(more.bars, true);
              st.earliestReached = more.earliestReached;
            } catch (e) {
              if (gen !== this.gen || (e instanceof DataError && e.kind === 'aborted')) return;
              this.notify({ id: `cmp-${sym}`, tone: 'warn', text: this.t('notice.cmpEarlyNotLoaded', { symbol: sym, reason: this.userMessage(e) }) });
              break;
            }
          }
        }
        this.pendingCompare.delete(sym);
        this.resolveAnchorState();
        this.invalidateLayers('data');
      }),
    );
  }

  private async reloadCompare(): Promise<void> {
    const gen = this.gen;
    const syms = this.compareSymbols;
    const next = new Map<string, SeriesStore>();
    for (const s of syms) next.set(s, this.compare.get(s) ?? createSeriesStore(s, this.interval));
    this.compare = next;
    for (const off of this.liveOffs) off();
    this.liveOffs = [];
    const first = this.primary.bars[0]?.t;
    await Promise.all(
      syms.map(async (s) => {
        const st = this.compare.get(s)!;
        if (st.length) return;
        try {
          const r = await this.fetch(s, this.interval, {});
          if (gen !== this.gen) return void this.staleIgnored++;
          st.mergeHistory(r.bars, true);
          st.earliestReached = r.earliestReached;
          let guard = 0;
          while (first !== undefined && st.length && st.bars[0].t > first && !st.earliestReached && guard++ < 30) {
            const more = await this.fetch(s, this.interval, { endBefore: st.bars[0].t });
            if (gen !== this.gen) return void this.staleIgnored++;
            st.mergeHistory(more.bars, true);
            st.earliestReached = more.earliestReached;
          }
        } catch (e) {
          if (gen !== this.gen) return;
          this.notify({ id: `cmp-${s}`, tone: 'warn', text: this.t('notice.cmpNotLoaded', { symbol: s, reason: this.userMessage(e) }) });
        }
      }),
    );
    if (gen !== this.gen || this.destroyed) return;
    this.subscribeLive(gen);
    this.resolveAnchorState();
    this.invalidate();
  }

  private subscribeLive(gen: number): void {
    if (!this.source || !this.source.capabilities().live) return;
    for (const off of this.liveOffs) off();
    this.liveOffs = [];
    for (const sym of [this.symbol, ...this.compareSymbols]) {
      const off = this.res.subscription(this.source.subscribe(sym, (m) => this.onStream(sym, m, gen)));
      this.liveOffs.push(off);
    }
  }

  private onStream(sym: string, msg: StreamMessage, gen: number): void {
    if (gen !== this.gen || this.destroyed) {
      this.staleIgnored++;
      return;
    }
    switch (msg.type) {
      case 'price': {
        const store = sym === this.symbol ? this.primary : this.compare.get(sym);
        if (store) this.handlePrice(store, msg.obs);
        break;
      }
      case 'transport': {
        if (sym !== this.symbol) break; // one transport per source; follow the primary lease
        this.transport = msg.state;
        // a break is remembered until the stream is open again: recovery usually goes
        // retrying → connecting → open, so "previous state" alone would miss it and the
        // reconnect notice would stay up over a live chart
        const restored = msg.state === 'open' && this.netBroken;
        if (msg.state === 'open') {
          this.netBroken = false;
          this.streamOpenedAt = Date.now();
        }
        // receipt bars have nothing to reconcile with (ADR-0015 §5): the silence stays a gap
        if (restored && isReceiptInterval(this.interval)) this.dismiss('net');
        else if (restored) {
          this.notify({ id: 'net', tone: 'info', text: this.t('notice.netRestored'), ttlMs: 4000 });
          this.requestReconcile(this.reconciledUntil ?? this.primary.last()?.t ?? 0, 50);
        }
        if (msg.state === 'offline' || msg.state === 'retrying') {
          this.netBroken = true;
          // a break in the stream: no signal window may span it (ADR-0013 §4)
          this.signals.discontinuity(null);
          // the header status already says "no connection · data as of … · Retry" for both states;
          // a banner over the chart would repeat it (and could outlive the break)
          this.dismiss('net');
        }
        this.emitData();
        this.dirtyUi = true;
        this.schedule();
        break;
      }
      case 'market':
        if (sym !== this.symbol) break;
        this.market = msg.state;
        if (msg.state === 'closed') {
          this.dataState = 'market_closed';
          this.requestReconcile(this.reconciledUntil ?? this.primary.last()?.t ?? 0, 300);
        }
        this.emitData();
        this.dirtyUi = true;
        this.schedule();
        break;
      case 'subscription':
        if (!msg.ok) {
          this.recordError('subscription', `${msg.symbol}: ${msg.detail ?? 'refused'}`);
          this.notify({ id: `sub-${msg.symbol}`, tone: 'warn', text: this.t('notice.liveUnavailable', { symbol: msg.symbol }) });
        }
        break;
    }
  }

  private handlePrice(store: SeriesStore, obs: PriceObservation): void {
    // signals see every observation, whatever the bar classifier decides below (ADR-0013 §2)
    const receivedAt = Date.now();
    this.signals.observe(obs.symbol === store.symbol ? obs : { ...obs, symbol: store.symbol }, receivedAt);
    const before = store.length;
    // receipt series key bars by receivedAt (ADR-0015); source-time series ignore it
    const out = store.applyObservation(obs, this.cal, receivedAt);
    if (out.kind === 'duplicate' || out.kind === 'outside-session' || out.kind === 'refused') return;
    this.lastUpdateAt = Date.now();
    this.asOf = Math.max(this.asOf ?? 0, obs.time);
    if (out.kind === 'new-bar') {
      if (store === this.primary && this.followLive && store.length > before) this.ts.shift(store.length - before);
      // the previous bar just closed → verify it against official history
      const prev = store.bars[store.length - 2];
      if (prev?.provisional) this.requestReconcile(prev.t, 1500);
      if (out.streamGapFrom !== undefined) {
        this.notify({ id: 'stream-gap', tone: 'warn', text: this.t('notice.streamGap') });
        this.requestReconcile(out.streamGapFrom, 300);
      }
      if (store === this.primary) this.afterDataChange();
    } else if (out.kind === 'stale-official') {
      this.requestReconcile(out.t, 1500);
    }
    if (this.dataState !== 'reconciling' && this.dataState !== 'market_closed') this.dataState = 'forming';
    if (store === this.primary || this.mode() === 'percent') {
      // the forming bar changed in place → 'tail' frame (partial series repaint); new bar → 'data'
      const inPlace = out.kind === 'updated' || (out.kind === 'late-extended' && out.t === store.last()?.t);
      if (inPlace) this.inv.mark('tail');
      else if (out.kind !== 'stale-official') this.inv.mark('data');
      this.dirtyUi = true;
      this.schedule();
    }
  }

  private requestReconcile(fromT: number, delay: number): void {
    // receipt bars have no official version to reconcile with (ADR-0015 §3)
    if (!this.source || isReceiptInterval(this.interval)) return;
    this.reconcileFrom = this.reconcileFrom === null ? fromT : Math.min(this.reconcileFrom, fromT);
    this.res.clearTimeout(this.reconcileTimer);
    const gen = this.gen;
    this.reconcileTimer = this.res.timeout(() => void this.runReconcile(gen), delay);
  }

  /** Re-fetch [from, now] and let official bars replace provisional ones; mark repaired gaps. */
  private async runReconcile(gen: number): Promise<void> {
    if (gen !== this.gen || this.reconcileFrom === null || !this.source) return;
    const from = this.reconcileFrom;
    this.reconcileFrom = null;
    const prevState = this.dataState;
    this.dataState = 'reconciling';
    this.emitData();
    this.dirtyUi = true;
    this.schedule();
    const gapsBefore = this.gaps.filter((g) => g.to >= from);
    try {
      // a comparison whose market has had no session since `from` has nothing new to reconcile:
      // asking anyway spends a credit per series every bar (e.g. AAPL/MSFT next to BTC on a weekend)
      const all = [this.primary, ...[...this.compare.values()].filter((st) => this.mayHaveNewBars(st, from))];
      const resps = await Promise.all(all.map((st) => this.fetch(st.symbol, this.interval, { range: { from, to: Number.MAX_SAFE_INTEGER } })));
      if (gen !== this.gen) return void this.staleIgnored++;
      resps.forEach((r, k) => {
        const st = all[k];
        // official bars replace provisional ones; a forming bar from history never rolls back a newer live close
        const bars = r.bars.filter((b) => !b.provisional || indexOfTime(st.bars, b.t) < 0);
        const len = st.length;
        if (st !== this.primary) {
          st.mergeHistory(bars, true);
          return;
        }
        // remember which bar is at the left edge before the merge changes indices
        const leftIdx = Math.max(0, Math.min(len - 1, Math.floor(this.ts.xToIndexFloat(0))));
        const leftT = st.bars[leftIdx]?.t;
        this.keepCrosshairBar(() => st.mergeHistory(bars, true));
        if (st.length <= len) return;
        if (this.followLive) {
          // repaired bars while following live: keep the live edge
          this.ts.shift(st.length - len);
        } else {
          // inserted inside: keep the same bars under the viewport by shifting for inserts left of the view
          const now = leftT === undefined ? -1 : indexOfTime(st.bars, leftT);
          if (now > leftIdx) this.ts.shift(now - leftIdx);
        }
      });
      this.asOf = resps[0].asOf;
      this.reconciledUntil = lastOfficial(this.primary.bars);
      this.reconcileAttempts = 0;
      this.afterDataChange();
      const stillMissing = new Set(this.gaps.map((g) => g.from));
      const fixed = gapsBefore.filter((g) => !stillMissing.has(g.from));
      if (fixed.length) {
        for (const g of fixed) this.repaired.push({ from: g.from, to: g.to, count: g.count });
        const n = fixed.reduce((a, g) => a + g.count, 0);
        this.notify({
          id: 'stream-gap',
          tone: 'info',
          text: this.t('notice.historyRepaired', { n, from: this.fmt.barTime(fixed[0].from, this.interval), to: this.fmt.barTime(fixed[fixed.length - 1].to, this.interval) }),
        });
      } else this.dismiss('stream-gap');
      if (this.transport === 'open') this.dismiss('net');
      this.dataState = this.market === 'closed' ? 'market_closed' : lastIsProvisional(this.primary.bars) ? 'forming' : 'history';
    } catch (e) {
      if (gen !== this.gen) return;
      if (e instanceof DataError && e.kind === 'aborted') return;
      this.dataState = 'partial';
      this.reconcileFrom = this.reconcileFrom === null ? from : Math.min(this.reconcileFrom, from);
      this.recordError('reconcile', (e as Error).message);
      if (this.transport === 'open' && this.reconcileAttempts < 4) {
        this.reconcileAttempts++;
        const gen2 = this.gen;
        this.reconcileTimer = this.res.timeout(() => void this.runReconcile(gen2), 1000 * 2 ** this.reconcileAttempts);
      }
      void prevState;
    }
    this.emitData();
    this.invalidate();
  }

  private async loadMore(gen: number): Promise<boolean> {
    if (!this.source || this.loadingMore || this.primary.earliestReached || !this.primary.length) return false;
    if (Date.now() < this.loadMoreBlockedUntil) return false;
    this.loadingMore = true;
    this.invalidate();
    let more = false;
    try {
      const r = await this.fetch(this.symbol, this.interval, { endBefore: this.primary.bars[0].t });
      if (gen !== this.gen) {
        this.staleIgnored++;
        return false;
      }
      if (this.pageFailures) {
        this.pageFailures = 0;
        this.dismiss('page');
      }
      const oldFirst = this.primary.bars[0].t;
      const m = this.keepCrosshairBar(() => this.primary.mergeHistory(r.bars, true));
      this.primary.earliestReached = r.earliestReached;
      this.ts.shift(m.prepended); // same bars stay under the same pixels; anchor untouched
      // the page is shown now, fading in; comparisons catch up on their own and never hold it back
      if (m.prepended > 0) this.startFadeIn(oldFirst);
      this.afterDataChange();
      this.resolveAnchorState();
      void this.extendCompares(gen);
      more = m.prepended > 0;
      return more;
    } catch (e) {
      if (gen !== this.gen || (e instanceof DataError && e.kind === 'aborted')) return false;
      this.recordError('history-page', (e as Error).message);
      // one quick silent retry (the provider sometimes drops a single page); then back off and say so
      if (this.pageFailures++ === 0) {
        this.loadMoreBlockedUntil = Date.now() + 700;
        this.res.timeout(() => this.maybeLoadMore(), 750);
        return false;
      }
      this.loadMoreBlockedUntil = Date.now() + 3000;
      this.notify({ id: 'page', tone: 'warn', text: this.t('notice.pageUnavailable', { reason: this.userMessage(e) }) });
      return false;
    } finally {
      if (gen === this.gen) {
        this.loadingMore = false;
        this.invalidate();
        // the user may already be past the next threshold: stay ahead without waiting for a scroll
        if (more) this.res.frame(() => this.maybeLoadMore());
      }
    }
  }

  /** Comparison series follow the primary's earliest bar, all in parallel (background priority). */
  private async extendCompares(gen: number): Promise<void> {
    const first = this.primary.bars[0]?.t;
    if (first === undefined) return;
    await Promise.all(
      [...this.compare.values()].map(async (st) => {
        let guard = 0;
        try {
          while (st.length && st.bars[0].t > first && !st.earliestReached && guard++ < 10) {
            const c = await this.fetch(st.symbol, this.interval, { endBefore: st.bars[0].t });
            if (gen !== this.gen) return;
            st.mergeHistory(c.bars, true);
            st.earliestReached = c.earliestReached;
            this.dirtyBase = true;
            this.schedule();
          }
        } catch {
          /* a comparison page that fails leaves that line shorter; the primary is unaffected */
        }
      }),
    );
    if (gen === this.gen) this.resolveAnchorState();
  }

  /**
   * Fade state for this frame. While it runs, every frame re-marks 'data' (a bounded animation:
   * FADE_MS, then it stops exactly at alpha = 1 and nothing more is scheduled).
   */
  private fadeFrame(bars: readonly { t: number }[]): { index: number; alpha: number } | null {
    const f = this.fade;
    if (!f) return null;
    const alpha = Math.min(1, (performance.now() - f.start) / FADE_MS);
    const index = indexAtOrBefore(bars as Bar[], f.beforeT);
    if (alpha >= 1 || index <= 0) {
      this.fade = null;
      return null;
    }
    this.res.frame(() => {
      if (!this.fade) return;
      this.inv.mark('data');
      this.schedule();
    });
    return { index: bars[index].t === f.beforeT ? index : index + 1, alpha: alpha * alpha * (3 - 2 * alpha) };
  }

  /** Newly prepended history fades in instead of popping (bars older than `beforeT`). */
  private startFadeIn(beforeT: number): void {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    this.fade = { beforeT, start: performance.now() };
    this.dirtyBase = true;
    this.schedule();
  }

  private async ensureCovered(t: number, gen: number): Promise<void> {
    let guard = 0;
    while (gen === this.gen && this.primary.length && this.primary.bars[0].t > t && !this.primary.earliestReached && guard++ < 40) {
      const ok = await this.loadMore(gen);
      if (!ok) break;
    }
  }

  private async ensureAnchorCovered(gen: number): Promise<void> {
    if (!this.anchor) return;
    const r = resolveAnchor(this.anchor, this.interval, this.cal);
    if (r.ok) await this.ensureCovered(r.barT, gen);
  }

  private maybeLoadMore(): void {
    if (!this.primary.length) return;
    // prefetch two screens (at least 150 bars) ahead of the left edge: a provider page can take
    // seconds, and the user must not reach the edge before it arrives (bounded by the page size)
    const { from } = this.ts.visibleRange();
    if (from < Math.min(PAGE, Math.max(150, Math.round(2 * this.ts.visibleBarCount())))) void this.loadMore(this.gen);
  }

  private afterDataChange(): void {
    this.gaps = gapsFor(this.primary.bars, this.interval, this.cal);
    this.dirtyBase = true;
    this.dirtyUi = true;
    this.schedule();
  }

  // =================================================================== anchor & compare
  private mode(): 'price' | 'percent' {
    return this.anchor && this.anchorState?.ok && this.scale === 'percent' ? 'percent' : 'price';
  }

  private startAnchorPick(): void {
    this.pickingAnchor = true;
    this.notify({
      id: 'pick',
      tone: 'info',
      text: this.t('notice.pickAnchor'),
      actions: [
        { label: this.t('notice.pickAnchorLastVisible'), run: () => this.setAnchorAtIndex(Math.min(this.primary.length - 1, this.ts.visibleRange().to)) },
        { label: this.t('common.cancel'), run: () => this.cancelPick() },
      ],
    });
    this.root.classList.add('tide-picking');
  }

  private cancelPick(): void {
    this.pickingAnchor = false;
    this.dismiss('pick');
    this.root.classList.remove('tide-picking');
    this.invalidate();
  }

  private setAnchorAtIndex(i: number): void {
    const bar = this.primary.bars[i];
    if (!bar) return;
    this.anchor = makeAnchor(bar.t, this.interval, this.cal);
    this.scale = 'percent';
    this.cancelPick();
    this.resolveAnchorState();
    this.commit();
    this.announce(this.t('notice.anchorSet', { time: this.fmt.barTime(bar.t, this.interval) }));
  }

  /** False only when the calendar proves the series' market had no session after `from` and nothing provisional is held. */
  private mayHaveNewBars(st: SeriesStore, from: number): boolean {
    const cal = this.calendarFor(st.symbol);
    if (!cal) return true;
    if (st.bars.some((b) => b.provisional && b.t >= from)) return true;
    const now = Date.now();
    if (bucketOf(now - 1, this.interval, cal) !== null) return true; // open now
    const lc = lastClosedBar(now, this.interval, cal);
    // unknown (calendar out of range) → ask; a session that closed after `from` → ask
    return lc === null || closeInstant(lc, this.interval, cal) > from;
  }

  /** The primary's market has no session right now by its calendar (null calendar range → false: unknown is not closed). */
  private marketClosedNow(): boolean {
    if (this.market === 'closed' || this.dataState === 'market_closed') return true;
    const now = Date.now();
    return this.cal.covers(localDateKey(now, this.cal.zone)) && bucketOf(now, '1min', this.cal) === null;
  }

  /**
   * Watermark of an empty chart (ADR-0018): a closed market is expected and says so; an empty
   * answer while the market is open (or unknown) is "no data", never dressed up as closed.
   */
  private emptyWatermark(): string | null {
    if (this.dataState === 'loading') return isReceiptInterval(this.interval) && this.source && this.marketClosedNow() ? this.t('watermark.marketClosed') : this.source ? null : this.t('watermark.loading');
    if (this.dataState === 'error') return this.t('watermark.unavailable');
    return this.marketClosedNow() && isReceiptInterval(this.interval) ? this.t('watermark.marketClosed') : this.t('watermark.empty');
  }

  /** Why a compared series has no value at bar `t`: its market had no session then, or the data is missing. */
  private missingLabel(symbol: string, t: number): string {
    const cal = symbol === this.symbol ? this.cal : this.calendarFor(symbol);
    const at = closeInstant(t, this.interval, this.cal) - 1;
    return cal && bucketOf(at, this.interval, cal) === null ? this.t('common.marketClosed') : this.t('common.noData');
  }

  /** Session calendar of a compared symbol (from the data source); null without a source. */
  private calendarFor(symbol: string): SessionCalendar | null {
    if (!this.source) return null;
    const spec = this.source.calendar(symbol);
    const key = `${symbol}|${spec.id}|${spec.validTo}`;
    let cal = this.cmpCalendars.get(key);
    if (!cal) {
      cal = calendarOf(spec);
      this.cmpCalendars.set(key, cal);
    }
    return cal;
  }

  /** Explains an as-of base (market closed at the base instant) with the actual close used. */
  private closedMarketNote(primaryAsOf: number | null, cmps: readonly string[], asOf: readonly (number | null)[]): string | null {
    const parts: string[] = [];
    if (primaryAsOf !== null) parts.push(`${this.symbol} — close ${this.closeLabel(primaryAsOf)}`);
    cmps.forEach((s, k) => {
      const t = asOf[k + 1];
      if (t === null || t === undefined) return;
      const cal = this.calendarFor(s) ?? this.cal;
      const at = isIntraday(this.interval) ? this.fmt.barTime(closeInstant(t, this.interval, cal), this.interval) : this.fmt.barTime(t, this.interval);
      parts.push(`${s} — close ${at}`);
    });
    if (!parts.length) return null;
    const when = this.anchor ? `close ${this.closeLabel(this.anchor.originBarT, this.anchor.originInterval)}` : this.t('notice.baseWord');
    return this.t('notice.closedMarket', { when, parts: parts.join('; ') });
  }

  private resolveAnchorState(): void {
    const prev = JSON.stringify(this.anchorState);
    if (!this.anchor) {
      this.anchorState = null;
      this.dismiss('anchor');
    } else {
      const r = resolveAnchor(this.anchor, this.interval, this.cal);
      if (!r.ok) {
        const detail = this.t(`anchor.${r.code}`);
        this.anchorState = { ok: false, barT: null, bases: [], shifted: false, detail };
        this.notify({
          id: 'anchor',
          tone: 'warn',
          text: this.t('notice.anchorNotRepresentable', { base: this.closeLabel(this.anchor.originBarT, this.anchor.originInterval), origin: INTERVAL_LABEL[this.anchor.originInterval], interval: INTERVAL_LABEL[this.interval], detail }),
          actions: [
            { label: this.t('notice.backTo', { interval: INTERVAL_LABEL[this.anchor.originInterval] }), run: () => this.setTimeframe(this.anchor!.originInterval) },
            { label: this.t('notice.newBase'), run: () => this.startAnchorPick() },
          ],
        });
      } else {
        // a comparison still loading (ADR-0012 S3) joins the common base once its page is merged;
        // one whose history failed or came back empty has its own notice and must not block the rest
        const cmps = this.compareSymbols.filter((s) => !this.pendingCompare.has(s) && (this.compare.get(s)?.length ?? 0) > 0);
        const series = [this.primary.bars, ...cmps.map((s) => this.compare.get(s)?.bars ?? [])];
        // non-trading time is normal: a series whose market was closed at the base instant uses
        // its last close before it (as-of), a gap inside its own session still needs a decision
        const closed = { interval: this.interval, calendars: [this.cal, ...cmps.map((s) => this.calendarFor(s))] };
        const cb = commonBase(series, r.barT, 0, closed);
        if (cb.ok) {
          const asOf: (number | null)[] = cb.asOf.slice();
          if (r.asOf) asOf[0] = cb.barT;
          this.anchorState = { ok: true, barT: cb.barT, bases: cb.bases, shifted: cb.shifted, asOf, symbols: [this.symbol, ...cmps] };
          const closedNote = this.closedMarketNote(r.asOf ? cb.barT : null, cmps, cb.asOf);
          if (cb.shifted) {
            this.notify({
              id: 'anchor',
              tone: 'info',
              text: this.t('notice.anchorShifted', { chosen: this.closeLabel(r.barT), common: this.closeLabel(cb.barT) }),
            });
          } else if (closedNote) {
            // resolveAnchorState runs on every data change: say it once per base, the legend keeps it
            if (closedNote !== this.lastClosedNote) this.notify({ id: 'anchor', tone: 'info', text: closedNote, ttlMs: 12_000 });
            this.lastClosedNote = closedNote;
          } else {
            this.lastClosedNote = null;
            this.dismiss('anchor');
          }
        } else {
          this.anchorState = { ok: false, barT: r.barT, bases: [], shifted: false, detail: cb.detail };
          const loading = cb.reason === 'not-loaded' && !this.primary.earliestReached;
          // never shift the base implicitly: propose the nearest earlier common observation
          const proposal = cb.reason === 'no-common-observation' ? commonBase(series, r.barT, 10, closed) : null;
          const all: [string, readonly Bar[]][] = [
            [this.symbol, this.primary.bars],
            ...cmps.map((s): [string, readonly Bar[]] => [s, this.compare.get(s)?.bars ?? []]),
          ];
          // name only the series that actually block: same rule as the base (closed market → as-of is fine)
          const missing = all
            .filter(([, b], k) =>
              k === 0 ? indexOfTime(b, r.barT) < 0 : !commonBase([this.primary.bars, b], r.barT, 0, { interval: this.interval, calendars: [this.cal, closed.calendars[k]] }).ok,
            )
            .map(([s]) => s);
          const first = this.primary.bars[0]?.t;
          const beforeHistory = first !== undefined && r.barT < first && this.primary.earliestReached;
          const where = `close ${this.closeLabel(r.barT)}`;
          const actions: Notice['actions'] = [];
          if (proposal && proposal.ok) actions.push({ label: this.t('notice.useClose', { time: this.closeLabel(proposal.barT) }), run: () => this.setAnchorTime(proposal.barT) });
          if (this.anchor.originInterval !== this.interval)
            actions.push({ label: this.t('notice.backTo', { interval: INTERVAL_LABEL[this.anchor.originInterval] }), run: () => this.setTimeframe(this.anchor!.originInterval) });
          actions.push({ label: this.t('notice.newBase'), run: () => this.startAnchorPick() });
          this.notify({
            id: 'anchor',
            tone: loading ? 'info' : 'warn',
            text: loading
              ? this.t('notice.anchorLoading')
              : beforeHistory
                ? this.t('notice.anchorBeforeHistory', { where, interval: INTERVAL_LABEL[this.interval], first: this.fmt.barTime(first, this.interval) })
                : this.t('notice.anchorNoCommon', { where, missing: missing.join(', ') }),
            actions,
          });
          // a page already in flight resolves the anchor again when it lands; starting another
          // coverage loop now would get `false` from loadMore at once and re-enter here in a tight loop
          if (loading && !this.loadingMore) {
            const gen = this.gen;
            void this.ensureCovered(r.barT, gen).then(() => gen === this.gen && this.resolveAnchorState());
          }
        }
      }
    }
    if (JSON.stringify(this.anchorState) !== prev) {
      const st = this.anchorState;
      this.emit('anchorChange', {
        anchor: this.anchor,
        baseTime: st?.ok ? st.barT : null,
        status: !this.anchor ? 'none' : st?.ok ? 'ok' : 'unavailable',
        detail: st?.detail,
      });
    }
    this.dirtyBase = true;
    this.dirtyUi = true;
    this.schedule();
  }

  private lines(): SeriesLine[] {
    const st = this.anchorState;
    if (!st?.ok) return [];
    const bars = this.primary.bars;
    const colors = [this.theme.accent, this.theme.series2, this.theme.series3, this.theme.event];
    const out: SeriesLine[] = [
      { label: this.symbol, valueAt: (i) => pctChange(bars[i]?.c, st.bases[0]), color: colors[0], ...SERIES_STYLE[0] },
    ];
    this.compareSymbols.forEach((s, k) => {
      const cb = this.compare.get(s)?.bars ?? [];
      // by symbol: a comparison still loading has no base yet (and must not borrow a neighbour's)
      const at = st.symbols ? st.symbols.indexOf(s) : k + 1;
      if (at < 1) return;
      const base = st.bases[at];
      out.push({
        label: s,
        valueAt: (i) => {
          const b = bars[i];
          if (!b) return NaN;
          const v = valueAt(cb, b.t); // exact time match only — no forward fill from the future
          return v === null ? NaN : pctChange(v, base);
        },
        color: colors[(k + 1) % colors.length],
        ...SERIES_STYLE[(k + 1) % SERIES_STYLE.length],
      });
    });
    return out;
  }

  // =================================================================== events
  toggleEvents(on = !this.eventsEnabled): void {
    this.eventsEnabled = on;
    if (on) void this.loadEventDaily();
    else {
      this.openEventId = null;
      this.ecOpen = false;
    }
    this.emitEc();
    this.commit();
    this.invalidate();
  }

  private async loadEventDaily(): Promise<void> {
    const gen = ++this.eventsGen;
    const symbol = this.symbol;
    if (!this.source) {
      // manual mode: host events + daily bars only if the chart itself is daily
      this.events = (this.hostEvents ?? []).filter((e) => e.symbol === symbol);
      this.eventDaily = this.interval === '1day' ? this.primary : null;
      this.invalidate();
      return;
    }
    // events of the previous instrument must not stay on screen (markers, counts) while loading
    if (this.events.some((e) => e.symbol !== symbol)) {
      this.events = [];
      this.eventIssues = [];
      this.eventContext = {};
      this.metricsCache.clear();
    }
    this.eventsLoading = true;
    if (this.popoverKind === 'events') this.renderPopover();
    const ac = this.res.request();
    try {
      const types = this.eventTypes;
      let resp: EventsResponse;
      if (this.hostEvents) resp = { events: this.hostEvents.filter((e) => e.symbol === symbol && types.includes(e.type)), issues: [] };
      else resp = await this.source.loadEvents(symbol, ac.signal, types);
      if (gen !== this.eventsGen || symbol !== this.symbol) return void this.staleIgnored++;
      // revenue: match each earnings release to the fiscal quarter it reports (engine rule)
      const stmts = resp.context?.statements ?? [];
      const evs = resp.events.map((e) =>
        e.type === 'earnings' && e.figures && stmts.length ? { ...e, figures: { ...e.figures, statement: matchStatement(e.date, stmts) } } : e,
      );
      this.events = evs.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
      this.eventIssues = resp.issues;
      this.eventContext = resp.context ?? {};
      this.metricsCache.clear();
      // daily prices back to the oldest event, plus the σ window before it
      const need = this.events.length ? this.cal.shiftTradingDays(dateKey(this.events[0].date), -(ENGINE_DEFAULTS.volWindow + 20)) : Infinity;
      // Daily bars come from the same bounded history cache as the chart (shared Bar objects, no
      // second copy): the chart's own daily series is reused as is, a cached series is extended,
      // and what was loaded here is written back, so opening 1D later is instant.
      const cache = this.runtime?.cache ?? null;
      const load = (req: HistoryRequest) => (this.runtime ? this.runtime.loader.load(req, ac.signal) : this.source!.loadHistory(req, ac.signal));
      const loadDaily = async (sym: string): Promise<SeriesStore> => {
        const own = sym === this.symbol && this.interval === '1day' ? this.primary : null;
        if (own && own.length && (own.earliestReached || own.bars[0].t <= need)) return own;
        let st = new SeriesStore(sym, '1day');
        const hit = cache?.get(sym, '1day', this.source!.now()) ?? null;
        let earliest = false;
        if (hit) {
          st.mergeHistory(hit.entry.bars, true);
          earliest = hit.entry.earliestReached;
        }
        let fetchedAt: number | undefined;
        let asOf: number | null | undefined;
        if (!hit?.fresh) {
          const r = await load({ symbol: sym, interval: '1day', limit: 5000, priority: 'background' });
          if (hit && !continuousWith(st.bars, r.bars)) {
            st = new SeriesStore(sym, '1day');
            earliest = false;
          }
          st.mergeHistory(r.bars, true);
          earliest = earliest || r.earliestReached;
          fetchedAt = r.fetchedAt;
          asOf = r.asOf;
        }
        let guard = 0;
        while (!earliest && st.length && st.bars[0].t > need && guard++ < 10) {
          const r = await load({ symbol: sym, interval: '1day', limit: 5000, endBefore: st.bars[0].t, priority: 'background' });
          if (gen !== this.eventsGen) break;
          st.mergeHistory(r.bars, true);
          earliest = r.earliestReached;
        }
        if (st.length) cache?.put(sym, '1day', { bars: st.bars, earliestReached: earliest, fetchedAt, asOf });
        return st;
      };
      // benchmark for "above the market": SPY for stocks (not for SPY itself, not for crypto)
      const inst = this.instruments.find((i) => i.symbol === symbol);
      const bench = inst?.kind === 'equity' && symbol !== BENCHMARK && this.instruments.some((i) => i.symbol === BENCHMARK) ? BENCHMARK : null;
      const [st, bst] = await Promise.all([loadDaily(symbol), bench && this.events.length ? loadDaily(bench).catch(() => null) : Promise.resolve(null)]);
      if (gen !== this.eventsGen || symbol !== this.symbol) return void this.staleIgnored++;
      this.eventDaily = st;
      this.benchDaily = bst;
      // the published calendar covers recent years only; older events align on sessions seen in history
      this.eventCalendar = calendarOf(extendWithHistory(this.cal.spec, (bst ?? st).bars.map((b) => b.t)));
      this.benchSymbol = bst ? bench : null;
      this.metricsCache.clear();
      this.dismiss('events');
      if (!this.events.length) this.notify({ id: 'events', tone: 'info', text: this.t('notice.eventsNone', { symbol }) });
      if (this.eventIssues.length)
        this.notify({
          id: 'events-partial',
          tone: 'warn',
          text: this.t('notice.eventsNotLoaded', { list: this.eventIssues.map((i) => `${this.t(`typeLower.${i.type}`)} — ${this.issueText(i)}`).join('; ') }),
        });
      else this.dismiss('events-partial');
    } catch (e) {
      if (gen !== this.eventsGen || (e instanceof DataError && e.kind === 'aborted')) return;
      this.notify({
        id: 'events',
        tone: 'error',
        text: this.t('notice.eventsFailed', { reason: this.userMessage(e) }),
        actions: [{ label: this.t('common.retry'), run: () => void this.loadEventDaily() }],
      });
    } finally {
      this.res.done(ac);
      if (gen === this.eventsGen) {
        this.eventsLoading = false;
        if (this.popoverKind === 'events') this.renderPopover();
      }
    }
    this.invalidate();
  }

  /** Plain-language description of an event with its reported figures and the price reaction. */
  private eventStory(e: MarketEvent): EventStory {
    const m = this.metricsOf(e);
    return describeEvent(e, {
      name: this.instruments.find((i) => i.symbol === e.symbol)?.name ?? e.symbol,
      daily: this.eventDaily?.bars ?? [],
      dailyLoaded: this.eventDaily !== null,
      cal: this.evCal(),
      fmt: this.fmt,
      t: this.t,
      priceDecimals: this.priceDecimals(),
      metrics: m.ok ? m.m : null,
      context: this.eventContext,
    });
  }

  private evCal(): SessionCalendar {
    return this.eventCalendar ?? this.cal;
  }

  /** Engine metrics of an event, cached until the daily data or the benchmark change. */
  private metricsOf(e: MarketEvent): MetricsResult {
    const daily = this.eventDaily?.bars ?? [];
    const key = `${daily.length}|${daily[daily.length - 1]?.t ?? 0}|${this.benchDaily?.length ?? 0}`;
    if (key !== this.metricsKey) {
      this.metricsCache.clear();
      this.metricsKey = key;
    }
    let r = this.metricsCache.get(e.id);
    if (!r) {
      r = eventMetrics(e, daily, this.evCal(), {
        bench: this.benchDaily && this.benchSymbol ? { symbol: this.benchSymbol, bars: this.benchDaily.bars } : null,
        all: this.events,
      });
      this.metricsCache.set(e.id, r);
    }
    return r;
  }

  /** Direction colour of an event marker. */
  private eventTone(e: MarketEvent): 'up' | 'down' | null {
    const d = e.details;
    if (e.type === 'earnings') {
      const s = epsSurprise(e.figures);
      return s?.verdict === 'beat' ? 'up' : s?.verdict === 'miss' ? 'down' : null;
    }
    if (d?.kind === 'analyst') return d.direction === 'up' ? 'up' : d.direction === 'down' ? 'down' : null;
    if (d?.kind === 'insider') return d.side === 'buy' ? 'up' : d.side === 'sell' ? 'down' : null;
    return null;
  }

  private eventIndex(ev: MarketEvent): number {
    const bars = this.primary.bars;
    if (!bars.length) return -1;
    const D = dateKey(ev.date);
    let t: number;
    if (this.interval === '1day') t = D;
    else if (this.interval === '1week') {
      const i = indexAtOrBefore(bars, D);
      return i >= 0 && D - bars[i].t < 7 * 86400000 ? i : -1;
    } else {
      const day = this.cal.isTradingDay(D) ? D : this.cal.nextTradingDay(D);
      t = this.cal.sessionOpen(day);
      const i = lowerBound(bars, t);
      return i < bars.length && barDay(bars[i].t, this.interval, this.cal) === day ? i : -1;
    }
    const i = lowerBound(bars, t);
    return i < bars.length && bars[i].t - t < 5 * 86400000 ? i : -1;
  }

  private eventMarks(): EventMark[] {
    if (!this.eventsEnabled) return [];
    const byIndex = new Map<number, MarketEvent[]>();
    for (const e of this.events) {
      if (!this.eventTypes.includes(e.type)) continue;
      const index = this.eventIndex(e);
      if (index < 0) continue;
      const list = byIndex.get(index) ?? [];
      list.push(e);
      byIndex.set(index, list);
    }
    const out: EventMark[] = [];
    for (const [index, list] of byIndex) {
      list.sort((x, y) => TYPE_PRIORITY.indexOf(x.type) - TYPE_PRIORITY.indexOf(y.type));
      const open = list.find((e) => e.id === this.openEventId);
      const main = open ?? list[0];
      out.push({
        index,
        id: main.id,
        ids: list.map((e) => e.id),
        letter: TYPE_LETTER[main.type],
        tone: this.eventTone(main),
        selected: list.some((e) => e.id === this.openEventId || this.ecIds.includes(e.id)),
        excluded: !alignEvent(main, this.evCal()).ok,
      });
    }
    return out.sort((x, y) => x.index - y.index);
  }

  private openEvent(id: string | null): void {
    this.openEventId = id;
    const ev = this.events.find((e) => e.id === id) ?? null;
    this.emit('eventSelect', { event: ev });
    this.commit();
    this.dirtyUi = true;
    this.invalidate();
  }

  private compareWithPrevious(id: string): void {
    const ev = this.events.find((e) => e.id === id);
    if (!ev) return;
    const prev = previousEvents(this.events, ev)
      .filter((e) => alignEvent(e, this.evCal()).ok)
      .slice(0, 2);
    this.ecIds = [ev.id, ...prev.map((e) => e.id)];
    this.ecOpen = true;
    this.ecPanel.resetHover(0);
    this.emitEc();
    this.commit();
    this.invalidate();
    queueMicrotask(() => this.ecPanel.focus());
  }

  private trajectories(): { ev: MarketEvent; tr: Trajectory }[] {
    const daily = this.eventDaily?.bars ?? [];
    return this.ecIds
      .map((id) => this.events.find((e) => e.id === id))
      .filter((e): e is MarketEvent => Boolean(e))
      .map((ev) => ({ ev, tr: eventTrajectory(ev, daily, this.evCal(), this.ecWindow) }));
  }

  private jumpToEvent(id: string): void {
    const ev = this.events.find((e) => e.id === id);
    if (!ev) return;
    const a = alignEvent(ev, this.evCal());
    const center = a.ok ? a.react : dateKey(ev.date);
    const from = this.evCal().shiftTradingDays(center, -20);
    const to = this.evCal().shiftTradingDays(center, 20);
    this.ecOpen = false;
    this.openEventId = id;
    this.pushViewHistory();
    const vp: ViewportSnapshot = { mode: 'range', from, to };
    const gen0 = this.gen;
    const select = () => {
      // select the event's bar so the legend and keyboard start from it
      const i = this.eventIndex(ev);
      this.crosshair = i >= 0 ? { index: i, y: null, pinned: true } : null;
      this.dirtyOverlay = true;
      this.invalidate();
    };
    if (this.interval !== '1day') {
      this.interval = '1day';
      this.emit('timeframeChange', { interval: '1day' });
      void this.loadSeries(vp).then(() => this.gen === gen0 + 1 && select());
    } else {
      this.crosshair = null;
      void this.ensureCovered(from, this.gen).then(() => {
        if (this.gen !== gen0) return;
        this.setRangeView(from, to);
        select();
      });
    }
    this.emitEc();
    this.commit();
    this.invalidate();
  }

  private emitEc(): void {
    this.emit('eventCompareChange', { eventIds: [...this.ecIds], window: { ...this.ecWindow }, open: this.ecOpen });
  }

  // =================================================================== viewport
  private defaultBars(): number {
    const w = this.layout.plotW || 600;
    return Math.max(30, Math.min(160, Math.round(w / 7)));
  }

  /** Viewport requested before the container had a size; applied on first layout. */
  private pendingView: ViewportSnapshot | null = null;

  private setLiveView(n: number): void {
    const len = this.primary.length;
    if (this.width <= 0) {
      this.pendingView = { mode: 'live', bars: n };
      this.followLive = true;
      return;
    }
    this.ts.width = this.layout.plotW;
    if (!len) return;
    this.ts.setVisibleIndices(Math.max(0, len - n), len - 1, 3);
    this.followLive = true;
  }

  private setRangeView(from: number, to: number): void {
    const bars = this.primary.bars;
    if (this.width <= 0) {
      this.pendingView = { mode: 'range', from, to };
      this.followLive = false;
      return;
    }
    this.ts.width = this.layout.plotW;
    if (!bars.length) return;
    // ADR-0018: a window without bars is a closed market (show the last session before it) or
    // data missing while the market was open (show the nearest earlier data and say so) —
    // never the next session's bars (look-ahead) and never a silent "no data"
    const p = isReceiptInterval(this.interval) ? null : resolveRange(bars, from, to, this.interval, this.cal);
    if (p && (p.kind === 'market-closed' || p.kind === 'missing' || p.kind === 'unknown-session')) {
      const at = p.kind === 'market-closed' ? p.index : Math.max(0, p.earlierIndex);
      this.ts.setVisibleIndices(Math.max(0, at - this.defaultBars() + 1), at, 3);
      this.followLive = false;
      this.reportPresence('view', to, p.kind === 'market-closed' ? p.barT : bars[at].t, p.kind, p.kind === 'missing' ? p.expectedT : null);
      return;
    }
    if (p) this.dismiss('presence-view');
    const i0 = Math.min(bars.length - 1, lowerBound(bars, from));
    const i1 = Math.max(i0, indexAtOrBefore(bars, to));
    this.ts.setVisibleIndices(i0, i1);
    this.followLive = false;
  }

  /**
   * ADR-0018: tell the person (and the host, via `dataPresence`) why the chart shows another time
   * than the one asked for. Closed market → neutral, transient; data missing while the market was
   * open → a warning that stays, with a retry: never papered over.
   */
  private reportPresence(
    target: 'view' | 'anchor',
    requested: number,
    resolved: number | null,
    reason: DataPresenceReason,
    expected: number | null,
    offer?: { label: string; run: () => void },
  ): void {
    const info: TideEventMap['dataPresence'] = { target, interval: this.interval, requested, resolved, reason, expected };
    this.lastPresence = info;
    this.emit('dataPresence', info);
    const when = this.fmt.barTime(requested, this.interval);
    const shown = resolved === null ? '' : this.closeLabel(resolved);
    const id = `presence-${target}`;
    if (reason === 'market-closed') {
      this.notify({ id, tone: 'info', text: this.t(`presence.${target}.closed`, { when, close: shown }), ttlMs: 10_000 });
    } else if (reason === 'unknown-session') {
      this.notify({ id, tone: 'info', text: this.t(`presence.${target}.unknown`, { when, shown }), ttlMs: 10_000 });
    } else {
      this.notify({
        id,
        tone: 'warn',
        text: this.t(`presence.${target}.missing`, { when, expected: expected === null ? when : this.fmt.barTime(expected, this.interval), shown }),
        actions: [...(offer ? [offer] : []), { label: this.t('common.retry'), run: () => void this.loadSeries(this.currentViewport()) }],
      });
    }
  }

  private currentViewport(): ViewportSnapshot | null {
    if (this.pendingView) return this.pendingView;
    const bars = this.primary.bars;
    if (!bars.length) return null;
    if (this.followLive) return { mode: 'live', bars: Math.max(10, Math.round(this.ts.visibleBarCount())) };
    const { from, to } = this.ts.visibleRange();
    const a = bars[Math.max(0, Math.min(bars.length - 1, from + 1))].t;
    const b = bars[Math.max(0, Math.min(bars.length - 1, to - 1))].t;
    return { mode: 'range', from: Math.min(a, b), to: Math.max(a, b) };
  }

  private updateFollow(): void {
    const len = this.primary.length;
    this.followLive = len > 0 && this.ts.rightIndex >= len - 1;
  }

  private pushViewHistory(): void {
    const vp = this.currentViewport();
    if (!vp) return;
    const last = this.viewHistory[this.viewHistory.length - 1];
    if (last && JSON.stringify(last.vp) === JSON.stringify(vp) && last.interval === this.interval) return;
    this.viewHistory.push({ interval: this.interval, vp });
    if (this.viewHistory.length > MAX_VIEW_HISTORY) this.viewHistory.shift();
    this.dirtyUi = true;
  }

  private back(): void {
    const prev = this.viewHistory.pop();
    if (!prev) return;
    if (prev.interval !== this.interval) {
      this.interval = prev.interval;
      this.emit('timeframeChange', { interval: prev.interval });
      void this.loadSeries(prev.vp);
    } else if (prev.vp.mode === 'live') this.setLiveView(prev.vp.bars);
    else this.setRangeView(prev.vp.from, prev.vp.to);
    this.commit();
    this.invalidate();
  }

  private resetView(): void {
    this.pushViewHistory();
    this.setLiveView(this.defaultBars());
    this.commit();
    this.invalidate();
  }

  // =================================================================== persistence
  /** A completed user action changed the research context or view. */
  private commit(): void {
    this.revision++;
    this.scheduleSave();
    this.dirtyUi = true;
    this.res.clearTimeout(this.rangeTimer);
    this.rangeTimer = this.res.timeout(() => this.emitRange(), 250);
  }

  private scheduleSave(): void {
    if (!this.store) return;
    this.res.clearTimeout(this.saveTimer);
    this.saveTimer = this.res.timeout(() => this.saveNow(), 400);
  }

  private saveNow(): void {
    if (!this.store || this.destroyed) return;
    this.res.clearTimeout(this.saveTimer);
    const ok = this.store.save(this.getSnapshot());
    if (ok) this.emit('persistence', { status: 'saved', bytes: this.store.lastBytes });
    else {
      this.emit('persistence', { status: 'failed', detail: this.store.lastError ?? 'unavailable' });
      this.notify({ id: 'persist', tone: 'warn', text: this.t('notice.persistNotSaved') });
    }
  }

  private applySnapshotFields(s: TideSnapshot): void {
    this.chartType = s.chartType;
    this.anchor = s.anchor;
    this.compareSymbols = (s.comparison?.symbols ?? []).filter((x) => x !== s.symbol);
    this.scale = s.scale;
    this.eventsEnabled = s.events.enabled;
    this.openEventId = s.events.openEventId;
    this.ecIds = s.events.compareIds;
    this.ecWindow = s.events.window;
    this.ecOpen = s.events.panelOpen && s.events.compareIds.length > 0;
    this.eventTypes = [...s.events.types];
    this.panels = { ...s.panels };
    this.revision = s.revision;
  }

  // =================================================================== events out
  private emit<K extends TideEventName>(event: K, payload: TideEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        (fn as (p: TideEventMap[K]) => void)(payload);
      } catch (e) {
        this.recordError('listener', (e as Error).message);
      }
    }
  }

  private emitRange(): void {
    const vp = this.currentViewport();
    const bars = this.primary.bars;
    if (!vp || !bars.length) return;
    const { from, to } = this.ts.visibleRange();
    this.emit('rangeChange', {
      from: bars[Math.max(0, Math.min(bars.length - 1, from))].t,
      to: bars[Math.max(0, Math.min(bars.length - 1, to))].t,
      interval: this.interval,
      followLive: this.followLive,
    });
  }

  private status(): DataStatus {
    return {
      transport: this.transport,
      data: this.dataState,
      market: this.market,
      asOf: this.asOf,
      lastUpdateAt: this.lastUpdateAt,
      reconciledUntil: this.reconciledUntil,
    };
  }

  private emitData(): void {
    this.emit('dataState', this.status());
  }

  private recordError(kind: string, message: string): void {
    this.errors.push({ at: Date.now(), kind, message });
    if (this.errors.length > 20) this.errors.shift();
    this.emit('error', { kind, message });
  }

  // =================================================================== rendering
  /** Everything changed (theme, DPR, external request): all layers and the DOM chrome. */
  invalidate(): void {
    this.inv.mark('surface');
    this.dirtyUi = true;
    this.schedule();
  }

  /** Invalidate only the layers that depend on `cause` (see CAUSE_LAYERS in view/renderer.ts). */
  private invalidateLayers(cause: InvalidationCause): void {
    this.inv.mark(cause);
    this.schedule();
  }

  private schedule(): void {
    if (this.destroyed || this.frameId !== -1) return;
    this.frameId = this.res.frame(() => {
      this.frameId = -1;
      this.flush();
    });
  }

  private flush(): void {
    if (this.destroyed) return;
    try {
      if (this.inv.pending) this.renderChart();
      if (this.dirtyUi) this.renderUi();
    } catch (e) {
      this.recordError('render', (e as Error).message);
    }
    this.dirtyUi = false;
  }

  /** Whether the primary series reports volume at all (crypto/forex from Twelve Data do not). */
  private volumeCache = { store: null as SeriesStore | null, len: -1, known: true };
  private volumeKnown(): boolean {
    const c = this.volumeCache;
    const st = this.primary;
    if (c.store !== st || c.len !== st.length) {
      // a series is "without volume" only when no loaded bar has one; any known value keeps the pane
      c.known = st.length === 0 || st.bars.some((b) => b.v !== null);
      c.store = st;
      c.len = st.length;
    }
    return c.known;
  }

  /** Characters of the widest price-axis label to expect (digit count can grow by one within the view). */
  private axisLabelChars(): number {
    if (this.mode() === 'percent') return 9; // "+123,45 %"
    const last = this.primary.last()?.c ?? 100;
    return Math.max(6, this.fmt.price(Math.abs(last) * 1.5, this.priceDecimals()).length);
  }

  private priceDecimals(): number {
    const last = this.primary.last()?.c ?? 100;
    return last >= 1000 ? 2 : last >= 1 ? 2 : 4;
  }

  private surfaceSize = '';

  /** Resolve shared geometry once, escalate if it moved, then draw exactly the dirty layers. */
  private renderChart(): void {
    if (this.width <= 0 || this.height <= 0) {
      this.inv.take();
      return;
    }
    const size = `${this.width}x${this.height}@${this.dpr}`;
    if (size !== this.surfaceSize) {
      this.surfaceSize = size;
      this.renderer.resize(this.width, this.height, this.dpr);
      this.inv.mark('surface');
    }
    if (this.inv.has('indicators')) this.studiesUi.controller.sync(this.primary.bars, `${this.symbol}|${this.interval}`);
    const L = (this.layout = computeLayout(
      this.width,
      this.height,
      this.panels.volume && this.opts.features?.volume !== false && this.volumeKnown(),
      this.eventsEnabled,
      this.studiesUi.controller.paneCount(),
      priceAxisWidth(this.axisLabelChars()),
    ));
    this.ts.width = L.plotW;
    if (this.primary.length) this.ts.clampTo(this.primary.length);
    this.ps.top = L.priceTop;
    this.ps.height = L.priceH;
    const mode = this.mode();
    const lines = mode === 'percent' ? this.lines() : [];
    let range = autoscale({ bars: this.primary.bars, ts: this.ts, mode, lines, chartType: this.chartType });
    if (mode === 'price' && this.primary.length) {
      const vr = this.ts.visibleRange();
      range = { ...range, ...this.studiesUi.controller.widen(range, Math.max(0, vr.from), Math.min(this.primary.length, vr.to)) };
    }
    if (this.manualPrice && this.manualPriceKey !== this.priceScaleKey()) this.manualPrice = null;
    if (this.manualPrice) this.ps.setRange(this.manualPrice, 0);
    else this.ps.setRange(range);
    const bars = this.primary.bars;
    // a 'tail' or 'pointer' frame must never draw against moved scales/ticks: escalate
    const key = geometryKey({
      width: this.width,
      height: this.height,
      dpr: this.dpr,
      plotW: L.plotW,
      priceTop: L.priceTop,
      priceH: L.priceH,
      volH: L.volH,
      eventH: L.eventH,
      priceMin: this.ps.min,
      priceMax: this.ps.max,
      barSpacing: this.ts.barSpacing,
      x0: this.ts.indexToX(0),
      barCount: bars.length,
      firstT: bars[0]?.t ?? null,
      mode,
      chartType: this.chartType,
    });
    if (key !== this.lastGeometry) {
      this.lastGeometry = key;
      this.inv.mark('viewport');
    }
    const inv = this.inv.take();
    const gaps: GapMark[] = this.gaps.map((g) => ({ after: indexAtOrBefore(bars, g.from), count: g.count }));
    const anchorIndex = this.anchorState?.barT !== null && this.anchorState?.barT !== undefined ? indexOfTime(bars, this.anchorState.barT) : null;
    const chart: ChartFrame = {
      zone: this.cal.zone,
      layout: L,
      dpr: this.dpr,
      theme: this.theme,
      fmt: this.fmt,
      interval: this.interval,
      chartType: this.chartType,
      bars,
      ts: this.ts,
      ps: this.ps,
      mode,
      lines,
      volume: L.volH > 0,
      gaps,
      events: this.eventMarks(),
      signals: this.signals.marks(this.symbol, bars, this.interval, this.cal),
      studies: this.studiesUi.controller.frame(),
      anchorIndex: anchorIndex !== null && anchorIndex >= 0 ? anchorIndex : null,
      anchorLabel: this.anchorState?.ok ? this.t('chart.anchorLabel') : null,
      showLastPrice: true,
      loadingLeft: this.loadingMore,
      edgeLabels: { loading: this.t('canvas.loadingHistory'), start: this.t('canvas.historyStart') },
      historyStart: this.primary.earliestReached,
      priceDecimals: this.priceDecimals(),
      fade: this.fadeFrame(bars),
      watermark: bars.length === 0 ? this.emptyWatermark() : null,
    };
    const c = this.crosshair;
    const bar = c ? bars[c.index] : undefined;
    const frame: Canvas2DFrame = {
      chart,
      crosshair: {
        layout: L,
        dpr: this.dpr,
        theme: this.theme,
        fmt: this.fmt,
        interval: this.interval,
        ts: this.ts,
        ps: this.ps,
        mode,
        index: c && bar ? c.index : null,
        y: c?.y ?? null,
        barT: bar?.t ?? null,
        pinned: c?.pinned ?? false,
        priceDecimals: this.priceDecimals(),
        pickingAnchor: this.pickingAnchor,
      },
    };
    const t0 = performance.now();
    const stats = this.renderer.render(frame, inv);
    this.frameTiming.push(performance.now() - t0);
    for (const l of stats.layers) this.layerTiming[l].push(stats.ms[l] ?? 0);
    if (stats.partial.length) this.partialFrames++;
    const chartDrawn = stats.layers.some((l) => l !== 'crosshair');
    if (chartDrawn) {
      this.renders++;
      this.loadTimer.frame(this.gen, this.primary.length > 0);
      if (this.panels.overview && this.opts.features?.overview !== false) this.renderOverview();
      if (this.ecOpen) this.renderEc();
    }
    if (stats.layers.includes('crosshair')) this.overlayRenders++;
    // legend values follow the bar under the crosshair, which a tail update may have changed
    if (stats.layers.length) this.renderLegend();
  }

  /** Render diagnostics: per-layer counts/percentiles and surface memory (no per-pixel data). */
  private renderDiagnostics() {
    return {
      renderer: this.renderer.capabilities.id,
      surfaces: this.renderer.capabilities.surfaces.length,
      backingBytes: this.renderer.backingBytes(),
      frame: this.frameTiming.summary(),
      partialFrames: this.partialFrames,
      layers: Object.fromEntries(LAYERS.map((l) => [l, this.layerTiming[l].summary()])) as Record<LayerId, ReturnType<DurationRing['summary']>>,
    };
  }

  private renderOverview(): void {
    const wrap = this.el.overview;
    const w = wrap.clientWidth;
    const hgt = 36;
    if (w <= 0) return;
    const { from, to } = this.ts.visibleRange();
    const ai = this.anchorState?.barT != null ? indexOfTime(this.primary.bars, this.anchorState.barT) : null;
    this.overviewGeom = drawOverview(this.ovCanvas, w, hgt, this.dpr, this.theme, this.primary.bars, from, to, ai, this.primary.earliestReached);
  }

  // =================================================================== DOM building
  private buildDom(): void {
    const e = this.el;
    e.symbol = h('select', { class: 'tide-select tide-symbol', 'aria-label': this.t('ui.instrument') });
    const tb = this.opts.ui?.toolbar ?? {};
    if (this.source?.searchInstruments && tb.search !== false) {
      const src = this.source;
      this.searchUi = new SymbolSearch({
        res: this.res,
        search: (q, signal) => src.searchInstruments!(q, signal),
        catalog: src.instrumentCatalog ? (signal) => src.instrumentCatalog!(signal) : undefined,
        onPick: (m) => this.pickInstrument(m),
        known: () => new Set(this.instruments.map((i) => i.symbol)),
        t: this.t,
        describeError: (e) => this.userMessage(e),
      });
    }
    e.quote = h('div', { class: 'tide-quote', 'aria-live': 'off' });
    e.intervals = h('div', { class: 'tide-seg tide-intervals', role: 'radiogroup', 'aria-label': this.t('ui.interval') });
    for (const i of this.offeredIntervals()) {
      e.intervals.append(h('button', { class: 'tide-seg-btn', role: 'radio', 'data-interval': i, 'aria-checked': 'false', type: 'button' }, INTERVAL_LABEL[i]));
    }
    e.intervalSelect = h('select', { class: 'tide-select tide-interval-select', 'aria-label': this.t('ui.interval') });
    for (const i of this.offeredIntervals()) e.intervalSelect.append(h('option', { value: i }, INTERVAL_LABEL[i]));
    e.chartType = h('button', { class: 'tide-btn tide-icon-btn', type: 'button', 'aria-label': this.t('ui.chartType'), title: this.t('ui.chartTypeTitle') });
    e.compareBtn = h('button', { class: 'tide-btn', type: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': 'false' }, this.t('ui.compare'));
    e.eventsBtn = h('button', { class: 'tide-btn', type: 'button', 'aria-pressed': 'false' }, this.t('ui.events'));
    e.studiesBtn = h('button', { class: 'tide-btn', type: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': 'false' }, this.t('studies.button'));
    e.status = h('div', { class: 'tide-status', role: 'status' });
    e.moreBtn = h('button', { class: 'tide-btn tide-icon-btn', type: 'button', 'aria-label': this.t('ui.more'), 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, '⋯');
    e.bar = h(
      'div',
      { class: 'tide-bar' },
      h('div', { class: 'tide-bar-main' }, e.symbol, this.searchUi?.root ?? null, e.quote),
      h('div', { class: 'tide-bar-tools' }, e.intervals, e.intervalSelect, e.chartType, e.compareBtn, e.eventsBtn, e.studiesBtn, e.moreBtn),
      e.status,
    );
    e.context = h('div', { class: 'tide-context' });
    e.legend = h('div', { class: 'tide-legend' });
    e.notices = h('div', { class: 'tide-notices', 'aria-live': 'polite' });
    e.card = h('div', { class: 'tide-card', role: 'dialog', 'aria-label': this.t('ui.eventDialog'), hidden: true });
    e.popover = h('div', { class: 'tide-popover', role: 'dialog', hidden: true });
    e.stage = h(
      'div',
      {
        class: 'tide-stage',
        tabindex: '0',
        role: 'group',
        'aria-roledescription': this.t('ui.chartRole'),
        'aria-label': this.t('ui.chartLabel'),
      },
      this.base,
      this.indicatorsCanvas,
      this.scalesCanvas,
      this.overlay,
      e.legend,
      e.notices,
      e.card,
    );
    e.ec = h('section', { class: 'tide-ec', hidden: true, 'aria-label': this.t('ui.ecSection') });
    e.overview = h('div', { class: 'tide-overview' }, this.ovCanvas);
    e.backBtn = h('button', { class: 'tide-btn tide-small', type: 'button', title: this.t('ui.backTitle') }, this.t('ui.back'));
    e.resetBtn = h('button', { class: 'tide-btn tide-small', type: 'button', title: this.t('ui.latestTitle') }, this.t('ui.latest'));
    e.nav = h('div', { class: 'tide-nav' }, e.backBtn, e.overview, e.resetBtn);
    e.sr = h('div', { class: 'tide-sr', 'aria-live': 'polite' });
    e.splash = h('div', { class: 'tide-splash', role: 'status', 'aria-label': this.t('ui.loadingData'), hidden: true });
    e.stage.append(e.splash);
    // "Auto" over the price axis: appears only after the person scaled prices by hand
    e.priceAuto = h('button', { class: 'tide-btn tide-small tide-price-auto', type: 'button', title: this.t('priceScale.autoTitle'), hidden: true }, this.t('priceScale.auto'));
    e.stage.append(e.priceAuto);
    if (tb.chartType === false) e.chartType.hidden = true;
    if (tb.more === false) e.moreBtn.hidden = true;
    if (this.opts.diagnostics) {
      this.diagPanel = new DiagnosticsPanel();
      e.stage.append(this.diagPanel.root);
    }
    e.attribution = h('div', { class: 'tide-attribution', hidden: true });
    e.help = h('div', { class: 'tide-popover tide-help', role: 'dialog', 'aria-label': this.t('ui.keys'), hidden: true });
    this.root.append(e.bar, e.context, h('div', { class: 'tide-body' }, e.stage, e.ec), e.nav, e.attribution, e.popover, e.help, e.sr);
  }

  private attachPlatform(): void {
    const e = this.el;
    const r = this.res;
    // resize: keep the temporal meaning of the window
    const ro = r.observe(
      new ResizeObserver((entries) => {
        const cr = entries[0]?.contentRect;
        if (cr) this.applySize(cr.width, cr.height);
      }),
    );
    ro.observe(e.stage);
    const ro2 = r.observe(new ResizeObserver(() => this.invalidate()));
    ro2.observe(e.overview);
    this.watchDpr();
    // theme
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    r.listen(mq, 'change', () => this.refreshTheme());
    // continuity
    r.listen(document, 'visibilitychange', () => {
      if (document.visibilityState === 'hidden') this.saveNow();
      else if (this.primary.length && this.source) this.requestReconcile(this.reconciledUntil ?? this.primary.last()!.t, 200);
    });
    r.listen(window, 'pagehide', () => this.saveNow());
    r.listen(window, 'online', () => this.primary.length && this.requestReconcile(this.reconciledUntil ?? this.primary.last()!.t, 200));

    // toolbar
    r.listen(e.symbol, 'change', () => this.setSeries((e.symbol as HTMLSelectElement).value));
    r.listen(e.intervals, 'click', (ev: Event) => {
      const t = (ev.target as HTMLElement).closest('[data-interval]') as HTMLElement | null;
      if (t) this.setTimeframe(t.dataset.interval as Interval);
    });
    r.listen(e.intervals, 'keydown', (ev: KeyboardEvent) => {
      if (ev.key !== 'ArrowRight' && ev.key !== 'ArrowLeft') return;
      ev.preventDefault();
      const list = this.offeredIntervals();
      const i = list.indexOf(this.interval) + (ev.key === 'ArrowRight' ? 1 : -1);
      const next = list[(i + list.length) % list.length];
      this.setTimeframe(next);
      (e.intervals.querySelector(`[data-interval="${next}"]`) as HTMLElement)?.focus();
    });
    r.listen(e.intervalSelect, 'change', () => this.setTimeframe((e.intervalSelect as HTMLSelectElement).value as Interval));
    r.listen(e.chartType, 'click', () => this.setChartType(this.chartType === 'candles' ? 'line' : 'candles'));
    r.listen(e.compareBtn, 'click', () => this.togglePopover('compare'));
    r.listen(e.eventsBtn, 'click', () => this.togglePopover('events'));
    r.listen(e.studiesBtn, 'click', () => this.togglePopover('studies'));
    // "retry" after a lost connection: reload the context (cached bars stay on screen, the stream re-subscribes)
    r.listen(e.status, 'click', (ev: Event) => {
      if ((ev.target as HTMLElement).closest('[data-act-status="reconnect"]')) void this.loadSeries(this.currentViewport());
    });
    r.listen(e.moreBtn, 'click', () => this.togglePopover('more'));
    r.listen(e.backBtn, 'click', () => this.back());
    r.listen(e.resetBtn, 'click', () => this.resetView());
    r.listen(e.priceAuto, 'click', () => this.setPriceAuto());
    r.listen(e.notices, 'click', (ev: Event) => {
      const b = (ev.target as HTMLElement).closest('button[data-notice]') as HTMLElement | null;
      if (!b) return;
      const n = this.notices.find((x) => x.id === b.dataset.notice);
      if (!n) return;
      const idx = Number(b.dataset.action);
      if (idx >= 0) n.actions?.[idx]?.run();
      else this.dismiss(n.id);
    });
    this.card = new EventCard(
      e.card,
      this.t,
      {
        close: () => {
          this.openEvent(null);
          this.el.stage.focus();
        },
        compare: (id) => this.compareWithPrevious(id),
        open: (id) => this.openEvent(id),
      },
      r,
    );
    r.listen(e.popover, 'click', (ev: Event) => this.onPopoverClick(ev));
    r.listen(e.popover, 'change', (ev: Event) => this.onPopoverChange(ev));
    const ecChanged = () => {
      this.emitEc();
      this.commit();
      this.invalidate();
    };
    this.ecPanel = new EventComparePanel(
      e.ec,
      this.t,
      {
        close: () => {
          this.ecOpen = false;
          ecChanged();
          this.el.eventsBtn.focus();
        },
        remove: (id) => {
          this.ecIds = this.ecIds.filter((x) => x !== id);
          if (!this.ecIds.length) this.ecOpen = false;
          ecChanged();
        },
        jump: (id) => this.jumpToEvent(id),
        add: (id) => {
          this.ecIds = [...this.ecIds, id].slice(0, 4);
          ecChanged();
        },
        setWindow: (w) => {
          this.ecWindow = w;
          ecChanged();
        },
      },
      r,
    );
    r.listen(e.help, 'click', (ev: Event) => {
      if ((ev.target as HTMLElement).closest('[data-close]')) this.closeLayer();
    });
    // outside click closes popovers
    r.listen(document, 'pointerdown', (ev: Event) => {
      const t = ev.target as Node;
      if (!e.popover.hidden && !e.popover.contains(t) && t !== e.compareBtn && t !== e.moreBtn && t !== e.studiesBtn) this.closePopover(false);
    });

    // chart gestures
    attachGestures(this.overlay, r, {
      hover: (x, y) => {
        if (this.crosshair?.pinned) return;
        this.setCrosshair(x, y, false);
      },
      leave: () => {
        if (this.crosshair && !this.crosshair.pinned) {
          this.crosshair = null;
          this.dirtyOverlay = true;
          this.schedule();
        }
      },
      tap: (x, y, type) => {
        if (this.priceAxisAt(x, y)) return;
        this.onTap(x, y, type);
      },
      doubleTap: (x, y) => (this.priceAxisAt(x, y) ? this.setPriceAuto() : this.resetView()),
      hitTest: (x, y) => (this.priceAxisAt(x, y) ? 'price-axis' : 'plot'),
      scalePrice: (f, y) => this.scalePriceBy(f, y),
      panPrice: (dy) => this.panPriceBy(dy),
      panBy: (dx) => {
        if (!this.primary.length) return;
        this.ts.pan(dx);
        this.ts.clampTo(this.primary.length);
        this.updateFollow();
        this.dirtyBase = true;
        this.schedule();
      },
      zoomAt: (f, x) => {
        if (!this.primary.length) return;
        // zoom around the cursor; when following live keep the right edge pinned
        this.ts.zoomAt(f, this.followLive ? this.layout.plotW : Math.min(x, this.layout.plotW));
        this.ts.clampTo(this.primary.length);
        this.dirtyBase = true;
        this.schedule();
      },
      commit: () => {
        this.pushViewHistory();
        this.updateFollow();
        this.maybeLoadMore();
        this.commit();
      },
    });
    r.listen(e.stage, 'keydown', (ev: KeyboardEvent) => this.onKey(ev));
    r.listen(this.root, 'keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !ev.defaultPrevented) {
        if (this.closeLayer()) ev.preventDefault();
      }
    });

    // overview navigator: drag/click to move the detail window
    let ovDrag = false;
    const ovMove = (x: number) => {
      const g = this.overviewGeom;
      if (!g || !this.primary.length) return;
      const span = this.ts.visibleBarCount();
      const center = g.iAt(x);
      this.ts.rightIndex = center + span / 2;
      this.ts.clampTo(this.primary.length);
      this.updateFollow();
      this.dirtyBase = true;
      this.schedule();
    };
    r.listen(e.overview, 'pointerdown', (ev: PointerEvent) => {
      ovDrag = true;
      this.pushViewHistory();
      e.overview.setPointerCapture(ev.pointerId);
      ovMove(ev.clientX - e.overview.getBoundingClientRect().left);
    });
    r.listen(e.overview, 'pointermove', (ev: PointerEvent) => {
      if (ovDrag) ovMove(ev.clientX - e.overview.getBoundingClientRect().left);
    });
    r.listen(e.overview, 'pointerup', () => {
      ovDrag = false;
      this.maybeLoadMore();
      this.commit();
    });

  }

  private watchDpr(): void {
    const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    const off = this.res.listen(mq, 'change', () => {
      off();
      this.dpr = window.devicePixelRatio || 1;
      this.invalidate();
      this.watchDpr();
    });
  }

  refreshTheme(): void {
    this.studiesUi.syncColors();
    this.theme = readTheme(this.root);
    this.invalidate();
  }

  setTheme(t: 'auto' | 'light' | 'dark'): void {
    this.root.dataset.theme = t;
    this.refreshTheme();
  }

  private applySize(w: number, hgt: number): void {
    w = Math.floor(w);
    hgt = Math.floor(hgt);
    if (w === this.width && hgt === this.height) return;
    const L = computeLayout(w, hgt, this.panels.volume, this.eventsEnabled);
    if (this.width === 0 || !this.primary.length) this.ts.width = L.plotW;
    else if (this.followLive) {
      const n = this.ts.visibleBarCount();
      this.ts.resize(L.plotW);
      void n;
    } else this.ts.resize(L.plotW); // same time range, new density
    this.width = w;
    this.height = hgt;
    this.layout = L;
    if (this.pendingView && w > 0) {
      const pv = this.pendingView;
      this.pendingView = null;
      this.ts.width = L.plotW;
      if (pv.mode === 'live') this.setLiveView(pv.bars);
      else this.setRangeView(pv.from, pv.to);
    }
    this.root.classList.toggle('tide-narrow', this.root.clientWidth < 560);
    this.invalidate();
  }

  // =================================================================== interaction handlers
  private setCrosshair(x: number, y: number | null, pinned: boolean): void {
    if (!this.primary.length) return;
    const i = Math.max(0, Math.min(this.primary.length - 1, this.ts.xToIndex(x)));
    this.crosshair = { index: i, y, pinned };
    this.dirtyOverlay = true;
    this.schedule();
  }

  private onTap(x: number, y: number, type: string): void {
    this.closePopover(false);
    if (!this.primary.length) return;
    const L = this.layout;
    // event markers first (enlarged hit area for touch)
    if (this.eventsEnabled && y >= L.eventTop - 6 && y <= L.timeTop + 4) {
      const tol = type === 'touch' ? 14 : 8;
      let best: EventMark | null = null;
      let bestD = Infinity;
      for (const m of this.eventMarks()) {
        const d = Math.abs(this.ts.indexToX(m.index) - x);
        if (d < tol && d < bestD) {
          best = m;
          bestD = d;
        }
      }
      if (best) {
        this.openEvent(best.id === this.openEventId ? null : best.id);
        return;
      }
    }
    if (x > L.plotW) return;
    const i = Math.max(0, Math.min(this.primary.length - 1, this.ts.xToIndex(x)));
    if (this.pickingAnchor) {
      this.setAnchorAtIndex(i);
      return;
    }
    if (this.crosshair?.pinned && this.crosshair.index === i) {
      this.crosshair = type === 'mouse' ? { index: i, y, pinned: false } : null;
    } else {
      this.crosshair = { index: i, y, pinned: true };
      const bar = this.primary.bars[i];
      this.emit('pointSelect', { time: bar.t, interval: this.interval, bar: { ...bar } });
      this.announce(this.legendText(i));
    }
    if (this.openEventId) this.openEvent(null);
    this.dirtyOverlay = true;
    this.schedule();
  }

  /** The session calendar and the time zone of every label follow the instrument. */
  private useCalendarOf(symbol: string): void {
    if (!this.source) return;
    this.cal = calendarOf(this.source.calendar(symbol));
    this.eventCalendar = null;
    this.metricsCache.clear();
    this.fmt = makeFormatters(this.i18n.formatLocale, this.cal.timezone, this.t);
  }

  /** Human label of the moment a bar closes: the date for daily/weekly bars, date + close time for intraday. */
  private closeLabel(barT: number, interval: Interval = this.interval): string {
    return isIntraday(interval) ? this.fmt.barTime(closeInstant(barT, interval, this.cal), interval) : this.fmt.barTime(barT, interval);
  }

  /** Runs a merge that may insert bars before existing ones and keeps the crosshair on the same bar (by time). */
  private keepCrosshairBar<T>(merge: () => T): T {
    const t = this.crosshair ? this.primary.bars[this.crosshair.index]?.t : undefined;
    const out = merge();
    if (this.crosshair && t !== undefined) {
      const i = indexOfTime(this.primary.bars, t);
      if (i >= 0) this.crosshair.index = i;
      else this.crosshair = null;
      this.dirtyOverlay = true;
    }
    return out;
  }

  private onKey(ev: KeyboardEvent): void {
    if (ev.isComposing || isEditable(ev.target) || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.key === '/' && this.searchUi) {
      ev.preventDefault();
      this.searchUi.open();
      return;
    }
    if (!this.primary.length) return;
    const len = this.primary.length;
    const cur = this.crosshair?.index ?? Math.min(len - 1, this.ts.visibleRange().to - 1);
    const center = this.layout.plotW / 2;
    let handled = true;
    switch (ev.key) {
      case 'ArrowLeft':
      case 'ArrowRight': {
        const dir = ev.key === 'ArrowRight' ? 1 : -1;
        if (ev.shiftKey) {
          this.ts.pan(-dir * 10 * this.ts.barSpacing);
          this.ts.clampTo(len);
          this.updateFollow();
          this.maybeLoadMore();
          this.commit();
          this.dirtyBase = true;
        } else {
          const i = Math.max(0, Math.min(len - 1, cur + dir));
          this.crosshair = { index: i, y: null, pinned: true };
          const { from, to } = this.ts.visibleRange();
          if (i <= from) this.ts.pan(this.ts.barSpacing * 2);
          if (i >= to) this.ts.pan(-this.ts.barSpacing * 2);
          this.updateFollow();
          this.dirtyBase = true;
          this.announce(this.legendText(i));
          const bar = this.primary.bars[i];
          this.emit('pointSelect', { time: bar.t, interval: this.interval, bar: { ...bar } });
        }
        break;
      }
      case '+':
      case '=':
      case '-':
      case '_': {
        const f = ev.key === '+' || ev.key === '=' ? 1.25 : 0.8;
        const x = this.crosshair ? this.ts.indexToX(this.crosshair.index) : this.followLive ? this.layout.plotW : center;
        this.ts.zoomAt(f, x);
        this.ts.clampTo(len);
        this.maybeLoadMore();
        this.commit();
        this.dirtyBase = true;
        break;
      }
      case 'Home':
      case '0':
        this.resetView();
        break;
      case 'b':
      case 'B':
        this.back();
        break;
      case 'a':
      case 'A':
        if (this.crosshair) this.setAnchorAtIndex(this.crosshair.index);
        else this.startAnchorPick();
        break;
      case 'e':
      case 'E':
        this.toggleEvents();
        break;
      case 'c':
      case 'C':
        this.togglePopover('compare');
        break;
      case '[':
      case ']': {
        // move the selection to the previous/next event marker
        const marks = this.eventMarks().map((m) => m.index).sort((a, b) => a - b);
        const target = ev.key === ']' ? marks.find((i) => i > cur) : [...marks].reverse().find((i) => i < cur);
        if (target === undefined) break;
        this.crosshair = { index: target, y: null, pinned: true };
        const { from, to } = this.ts.visibleRange();
        if (target <= from || target >= to - 1) this.ts.pan(this.layout.plotW / 2 - this.ts.indexToX(target));
        this.ts.clampTo(len);
        this.updateFollow();
        this.maybeLoadMore();
        this.dirtyBase = true;
        const mark = this.eventMarks().find((m) => m.index === target);
        const evAt = mark ? this.events.find((e) => e.id === mark.id) : undefined;
        this.announce(evAt ? this.t('ui.eventDetails', { story: this.eventStory(evAt).short }) : this.legendText(target));
        break;
      }
      case 'Enter': {
        const m = this.crosshair ? this.eventMarks().find((x) => x.index === this.crosshair!.index) : undefined;
        if (m) this.openEvent(m.id);
        else if (this.pickingAnchor && this.crosshair) this.setAnchorAtIndex(this.crosshair.index);
        else handled = false;
        break;
      }
      case '?':
        this.togglePopover('help');
        break;
      default:
        handled = false;
    }
    if (handled) {
      ev.preventDefault();
      this.dirtyOverlay = true;
      this.schedule();
    }
  }

  /** Close the topmost transient layer. Returns true if something was closed. */
  private closeLayer(): boolean {
    if (!this.el.help.hidden) {
      this.el.help.hidden = true;
      this.el.stage.focus();
      return true;
    }
    if (!this.el.popover.hidden) {
      this.closePopover(true);
      return true;
    }
    if (this.pickingAnchor) {
      this.cancelPick();
      return true;
    }
    if (this.openEventId) {
      this.openEvent(null);
      this.el.stage.focus();
      return true;
    }
    if (this.ecOpen) {
      this.ecOpen = false;
      this.emitEc();
      this.commit();
      this.invalidate();
      this.el.eventsBtn.focus();
      return true;
    }
    if (this.crosshair?.pinned) {
      this.crosshair = null;
      this.dirtyOverlay = true;
      this.schedule();
      return true;
    }
    return false;
  }

  // =================================================================== UI rendering
  private popoverKind: 'compare' | 'more' | 'help' | 'events' | 'studies' | null = null;

  private togglePopover(kind: 'compare' | 'more' | 'help' | 'events' | 'studies'): void {
    if (kind === 'help') {
      this.el.help.hidden = !this.el.help.hidden;
      if (!this.el.help.hidden) this.renderHelp();
      return;
    }
    if (this.popoverKind === kind) return this.closePopover(true);
    this.popoverKind = kind;
    this.el.popover.hidden = false;
    this.el.popover.dataset.kind = kind;
    this.el.compareBtn.setAttribute('aria-expanded', String(kind === 'compare'));
    this.el.moreBtn.setAttribute('aria-expanded', String(kind === 'more'));
    this.el.eventsBtn.setAttribute('aria-expanded', String(kind === 'events'));
    this.el.studiesBtn.setAttribute('aria-expanded', String(kind === 'studies'));
    this.renderPopover();
    (this.el.popover.querySelector('button, input, select') as HTMLElement | null)?.focus();
  }

  private closePopover(returnFocus: boolean): void {
    if (this.popoverKind === null) return;
    const was = this.popoverKind;
    this.popoverKind = null;
    this.el.popover.hidden = true;
    this.el.compareBtn.setAttribute('aria-expanded', 'false');
    this.el.moreBtn.setAttribute('aria-expanded', 'false');
    this.el.eventsBtn.setAttribute('aria-expanded', 'false');
    this.el.studiesBtn.setAttribute('aria-expanded', 'false');
    if (returnFocus) (was === 'compare' ? this.el.compareBtn : was === 'events' ? this.el.eventsBtn : was === 'studies' ? this.el.studiesBtn : this.el.moreBtn).focus();
  }

  private renderPopover(): void {
    const p = this.el.popover;
    clear(p);
    if (this.popoverKind === 'compare') {
      const cands = (this.opts.compareCandidates ?? this.instruments.map((i) => i.symbol)).filter((s) => s !== this.symbol);
      const st = this.anchorState;
      p.append(
        h('div', { class: 'tide-pop-title' }, this.t('compare.title')),
        h('p', { class: 'tide-pop-note' }, this.t('compare.summary')),
        h(
          'details',
          { class: 'tide-disclose' },
          h('summary', {}, this.t('disclose.how')),
          h('p', { class: 'tide-pop-note' }, this.t('compare.note1'), h('sub', {}, this.t('compare.noteBase')), this.t('compare.note2')),
        ),
        h('div', { class: 'tide-pop-label' }, this.t('compare.instruments')),
        ...cands.map((s) =>
          h(
            'label',
            { class: 'tide-check' },
            h('input', { type: 'checkbox', 'data-cmp': s, checked: this.compareSymbols.includes(s) }),
            ` ${s}`,
            h('span', { class: 'tide-muted' }, ` ${this.instruments.find((i) => i.symbol === s)?.name ?? ''}`),
          ),
        ),
        h('div', { class: 'tide-pop-label' }, this.t('compare.base')),
        h(
          'p',
          { class: 'tide-pop-note' },
          this.anchor
            ? st?.ok
              ? `close ${this.closeLabel(st.barT!)}${st.shifted ? this.t('anchor.commonSuffix') : ''}`
              : this.t('compare.baseNotRepresentable', { interval: INTERVAL_LABEL[this.interval], detail: st?.detail ?? '' })
            : this.t('compare.baseNone'),
        ),
        h(
          'div',
          { class: 'tide-row' },
          h('button', { class: 'tide-btn', type: 'button', 'data-act': 'pick' }, this.anchor ? this.t('compare.changeBase') : this.t('compare.pickOnChart')),
          this.anchor ? h('button', { class: 'tide-btn', type: 'button', 'data-act': 'clear-anchor' }, this.t('compare.clearBase')) : null,
        ),
        h('div', { class: 'tide-pop-label' }, this.t('compare.scale')),
        h(
          'div',
          { class: 'tide-seg', role: 'radiogroup', 'aria-label': this.t('compare.scale') },
          h('button', { class: 'tide-seg-btn', type: 'button', role: 'radio', 'data-act': 'scale-percent', 'aria-checked': String(this.scale === 'percent'), disabled: !this.anchor }, this.t('compare.scalePercent')),
          h('button', { class: 'tide-seg-btn', type: 'button', role: 'radio', 'data-act': 'scale-price', 'aria-checked': String(this.scale === 'price') }, this.t('compare.scalePrice')),
        ),
      );
    } else if (this.popoverKind === 'events') {
      const counts = new Map<EventType, number>();
      for (const e of this.events) counts.set(e.type, (counts.get(e.type) ?? 0) + 1);
      p.append(
        ...buildEventsMenu(
          {
            enabled: this.eventsEnabled,
            types: this.eventTypes,
            counts,
            issues: new Map(this.eventIssues.map((i) => [i.type, i.reason])),
            loading: this.eventsLoading,
            instrumentKind: this.instruments.find((i) => i.symbol === this.symbol)?.kind,
            bench: this.benchSymbol,
          },
          this.t,
        ),
      );
    } else if (this.popoverKind === 'more') {
      const theme = this.root.dataset.theme ?? 'auto';
      p.append(
        h('div', { class: 'tide-pop-label' }, this.t('more.theme')),
        h(
          'div',
          { class: 'tide-seg', role: 'radiogroup', 'aria-label': this.t('more.theme') },
          ...(['auto', 'light', 'dark'] as const).map((t) =>
            h('button', { class: 'tide-seg-btn', type: 'button', role: 'radio', 'data-theme-set': t, 'aria-checked': String(theme === t) }, t === 'auto' ? this.t('more.themeAuto') : t === 'light' ? this.t('more.themeLight') : this.t('more.themeDark')),
          ),
        ),
        h('label', { class: 'tide-check' }, h('input', { type: 'checkbox', 'data-panel': 'volume', checked: this.panels.volume }), this.t('more.volume')),
        h('label', { class: 'tide-check' }, h('input', { type: 'checkbox', 'data-panel': 'overview', checked: this.panels.overview }), this.t('more.overview')),
        h('div', { class: 'tide-row' }, h('button', { class: 'tide-btn', type: 'button', 'data-act': 'help' }, this.t('more.keys'))),
      );
      this.studiesUi.renderLook(p);
    } else if (this.popoverKind === 'studies') {
      this.studiesUi.renderIndicators(p);
    }
  }

  private onPopoverClick(ev: Event): void {
    const t = ev.target as HTMLElement;
    const act = t.closest('[data-act]') as HTMLElement | null;
    const th = t.closest('[data-theme-set]') as HTMLElement | null;
    if (th) {
      this.setTheme(th.dataset.themeSet as 'auto' | 'light' | 'dark');
      this.renderPopover();
      return;
    }
    if (!act) return;
    switch (act.dataset.act) {
      case 'pick':
        this.closePopover(false);
        this.startAnchorPick();
        this.el.stage.focus();
        break;
      case 'clear-anchor':
        this.setAnchorTime(null);
        this.renderPopover();
        break;
      case 'scale-percent':
        this.scale = 'percent';
        this.commit();
        this.invalidate();
        this.renderPopover();
        break;
      case 'scale-price':
        this.scale = 'price';
        this.commit();
        this.invalidate();
        this.renderPopover();
        break;
      case 'help':
        this.closePopover(false);
        this.togglePopover('help');
        break;
    }
  }

  private onPopoverChange(ev: Event): void {
    const t = ev.target as HTMLInputElement;
    if (t.dataset.evmaster) {
      this.toggleEvents(t.checked);
      this.renderPopover();
      return;
    }
    if (t.dataset.evtype) {
      const type = t.dataset.evtype as EventType;
      this.eventTypes = EVENT_TYPES.filter((x) => (x === type ? t.checked : this.eventTypes.includes(x)));
      if (this.openEventId && !this.events.some((e) => e.id === this.openEventId && this.eventTypes.includes(e.type))) this.openEventId = null;
      this.commit();
      if (this.eventsEnabled) void this.loadEventDaily().then(() => this.popoverKind === 'events' && this.renderPopover());
      else this.toggleEvents(true);
      this.invalidate();
      return;
    }
    if (t.dataset.cmp) {
      const s = t.dataset.cmp;
      const next = t.checked ? [...this.compareSymbols, s] : this.compareSymbols.filter((x) => x !== s);
      this.setComparisonSymbols(next);
      this.renderPopover();
    } else if (t.dataset.panel) {
      this.panels[t.dataset.panel as 'volume' | 'overview'] = t.checked;
      this.commit();
      this.invalidate();
    }
  }

  private renderHelp(): void {
    const rows: [string, string][] = [
      ['← →', this.t('help.arrows')],
      ['Shift + ← →', this.t('help.shiftArrows')],
      ['+ / −', this.t('help.zoom')],
      ['A', this.t('help.anchor')],
      ['C', this.t('help.compare')],
      ['E', this.t('help.events')],
      ['[ / ]', this.t('help.eventNav')],
      ['Enter', this.t('help.enter')],
      ['B', this.t('help.back')],
      ['Home / 0', this.t('help.home')],
      ['Esc', this.t('help.esc')],
      [this.t('help.wheelKey'), this.t('help.wheel')],
      [this.t('help.dblKey'), this.t('help.dbl')],
    ];
    clear(this.el.help);
    this.el.help.append(
      h('div', { class: 'tide-pop-title' }, this.t('help.title')),
      h('dl', { class: 'tide-keys' }, ...rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
      h('button', { class: 'tide-btn', type: 'button', 'data-close': '1' }, this.t('common.close')),
    );
  }

  /** Opens an instrument found by search: the source learns its exchange and calendar first. */
  private pickInstrument(m: InstrumentMatch): void {
    const { supported: _s, reason: _r, ...inst } = m;
    this.source?.rememberInstrument?.(inst);
    if (!this.instruments.some((i) => i.symbol === inst.symbol)) this.instruments = [...this.instruments, inst];
    this.syncChrome();
    this.setSeries(inst.symbol);
    this.announce(this.t('ui.instrumentOpened', { symbol: inst.symbol, name: inst.name, exchange: inst.exchange }));
  }

  private async resolveMissing(symbols: string[]): Promise<void> {
    const resolve = this.source?.resolveInstrument?.bind(this.source);
    if (!resolve) return;
    for (const s of symbols) {
      if (this.instruments.some((i) => i.symbol === s)) continue;
      const ac = this.res.request();
      try {
        const inst = await resolve(s, ac.signal);
        if (inst && !this.instruments.some((i) => i.symbol === s)) this.instruments = [...this.instruments, inst];
        if (inst && s === this.symbol) this.useCalendarOf(s);
      } catch {
        /* unknown or offline: the caller falls back to the first instrument and says so */
      } finally {
        this.res.done(ac);
      }
    }
  }

  private syncChrome(): void {
    const e = this.el;
    const sel = e.symbol as HTMLSelectElement;
    const list = this.instruments.length ? this.instruments : [{ symbol: this.symbol, name: this.symbol } as Instrument];
    if (sel.options.length !== list.length || [...sel.options].some((o, i) => o.value !== list[i].symbol)) {
      clear(sel);
      for (const i of list) sel.append(h('option', { value: i.symbol, title: `${i.name} · ${i.exchange}` }, i.symbol));
    }
    sel.value = this.symbol;
    this.dirtyUi = true;
    this.schedule();
  }

  private renderUi(): void {
    const e = this.el;
    // interval controls
    for (const b of e.intervals.querySelectorAll<HTMLElement>('[data-interval]')) {
      const on = b.dataset.interval === this.interval;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    (e.intervalSelect as HTMLSelectElement).value = this.interval;
    (e.symbol as HTMLSelectElement).value = this.symbol;
    setText(e.chartType, this.chartType === 'candles' ? '▮▯' : '╱');
    e.chartType.setAttribute('aria-label', this.t(this.chartType === 'candles' ? 'ui.chartTypeCandles' : 'ui.chartTypeLine'));
    e.compareBtn.classList.toggle('tide-on', this.compareSymbols.length > 0 || this.mode() === 'percent');
    setText(e.compareBtn, this.compareSymbols.length ? this.t('ui.compareCount', { n: this.compareSymbols.length }) : this.t('ui.compare'));
    e.eventsBtn.setAttribute('aria-pressed', String(this.eventsEnabled));
    e.eventsBtn.classList.toggle('tide-on', this.eventsEnabled);
    if (this.opts.features?.compare === false) e.compareBtn.hidden = true;
    if (this.opts.features?.events === false) e.eventsBtn.hidden = true;
    e.backBtn.toggleAttribute('disabled', this.viewHistory.length === 0);
    e.resetBtn.toggleAttribute('disabled', this.followLive && Math.abs(this.ts.visibleBarCount() - this.defaultBars()) < 1);
    this.renderPriceAuto();
    e.nav.hidden = !(this.panels.overview && this.opts.features?.overview !== false);
    this.renderQuote();
    this.renderStatus();
    this.renderAttribution();
    this.renderContext();
    this.renderNotices();
    this.renderCard();
    this.renderEcPanel();
    this.renderLegend();
    if (this.popoverKind === 'compare') {
      // keep anchor text fresh without stealing focus
      const note = e.popover.querySelectorAll('.tide-pop-note')[1];
      if (note && this.anchorState?.ok) setText(note, `close ${this.closeLabel(this.anchorState.barT!)}${this.anchorState.shifted ? this.t('anchor.commonSuffix') : ''}`);
    }
  }

  private renderQuote(): void {
    const q = this.el.quote;
    const bars = this.primary.bars;
    const last = bars[bars.length - 1];
    if (!last) {
      setText(q, '—');
      return;
    }
    // change vs the previous session close (explicit basis)
    let prevClose: number | null = null;
    if (isIntraday(this.interval)) {
      const day = localDateKey(last.t, this.cal.zone);
      for (let i = bars.length - 1; i >= 0; i--) {
        if (localDateKey(bars[i].t, this.cal.zone) < day) {
          prevClose = bars[i].c;
          break;
        }
      }
    } else if (bars.length > 1) prevClose = bars[bars.length - 2].c;
    const d = this.priceDecimals();
    const chg = prevClose ? last.c - prevClose : null;
    const pct = prevClose ? pctChange(last.c, prevClose) : NaN;
    const dir = chg === null ? '' : chg > 0 ? '▲' : chg < 0 ? '▼' : '■';
    clear(q);
    add(q,
      h('span', { class: 'tide-last' }, this.fmt.price(last.c, d)),
      chg === null
        ? null
        : h(
            'span',
            { class: `tide-chg ${chg > 0 ? 'up' : chg < 0 ? 'down' : ''}`, title: this.t('quote.changeTitle') },
            ` ${dir} ${chg > 0 ? '+' : chg < 0 ? '−' : ''}${this.fmt.price(Math.abs(chg), d)} (${this.fmt.pct(pct)})`,
          ),
      last.provisional ? h('span', { class: 'tide-badge tide-forming', title: this.t('quote.formingTitle') }, this.t('common.forming')) : null,
    );
  }

  /**
   * Text for the person using the chart: what happened and what they can do. Provider codes,
   * credit numbers and transport internals stay in diagnostics (`getDiagnostics().errors`).
   */
  /** An event type that could not be loaded: localized by error kind, else the source's text. */
  private issueText(i: { reason: string; kind?: DataError['kind'] }): string {
    return i.kind ? this.userMessage(new DataError(i.kind, i.reason)) : i.reason;
  }

  private userMessage(e: unknown): string {
    if (e instanceof DataError) {
      switch (e.kind) {
        case 'rate_limit':
          return this.t('error.rate_limit');
        case 'entitlement':
          return this.t('error.entitlement');
        case 'network':
          return this.t('error.network');
        case 'not_found':
        case 'no_history':
          return this.t('error.no_data');
        case 'auth':
          return this.t('error.auth');
        default:
          return this.t('error.provider');
      }
    }
    return this.t('error.unknown');
  }

  /**
   * One short line about what matters for a decision: is the quote current, is the session open,
   * are data available. No transport names, counters or provider limits.
   */
  private renderStatus(): void {
    const v = this.currentStatus();
    const changed = !sameStatus(this.statusView, v);
    this.statusView = v;
    if (changed) {
      this.renderStatusLine(v);
      this.emit('status', v);
    }
    this.renderSplash();
  }

  /** Technical runtime state → semantic status (presentation projection; runtime states unchanged). */
  private currentStatus(): MarketDataStatusView {
    // closed session: the data are as of the last close, not as of the moment they were fetched
    const last = this.primary.last();
    const closed = this.market === 'closed' || this.dataState === 'market_closed';
    const closedAt = last && closed && !isReceiptInterval(this.interval) ? closeInstant(last.t, this.interval, this.cal) : null;
    const asOf = this.asOf ?? this.lastUpdateAt;
    return presentMarketDataStatus({
      hasSource: !!this.source,
      sourceLive: this.source?.capabilities().live ?? false,
      hasBars: this.primary.length > 0,
      transport: this.transport,
      data: this.dataState,
      market: this.market,
      asOf: closedAt !== null ? Math.min(closedAt, asOf ?? closedAt) : asOf,
      lastUpdateAt: this.lastUpdateAt,
      streamOpenedAt: this.streamOpenedAt,
      now: Date.now(),
      staleAfterMs: this.opts.ui?.staleAfterMs ?? DEFAULT_STALE_AFTER_MS,
    });
  }

  private renderStatusLine(v: MarketDataStatusView): void {
    const s = this.el.status;
    const mode = this.opts.ui?.status ?? 'full';
    s.hidden = mode === 'hidden';
    s.toggleAttribute('data-compact', mode === 'compact');
    const asOf = this.asOfLabel(v.asOf, v.kind === 'live');
    const headline = this.t(`dataStatus.${v.kind}`, { asOf });
    // the "why" stays one hover / focus away: reasons that change how to read the numbers
    const why = [this.t(`dataStatus.why.${v.kind}`), ...v.reasons.map((r) => this.t(`dataStatus.why.${r}`))];
    if (asOf && mode === 'compact') why.unshift(this.t('dataStatus.asOfLabel', { asOf }));
    const title = [...new Set(why)].join(' ');
    clear(s);
    const [word, ...rest] = headline.split(' · ');
    s.append(
      h(
        'span',
        { class: `tide-state tide-${v.tone}`, 'data-kind': v.kind, title, tabindex: '0', 'aria-label': `${headline}. ${title}` },
        h('span', { class: 'tide-dot', 'aria-hidden': 'true' }),
        word,
        rest.length ? h('span', { class: 'tide-asof' }, ` · ${rest.join(' · ')}`) : null,
      ),
    );
    if (v.canRetry && this.source && this.dataState !== 'loading') {
      s.append(h('button', { class: 'tide-btn tide-small', type: 'button', 'data-act-status': 'reconnect' }, this.t('common.retry')));
    }
    s.dataset.tone = v.tone;
    s.dataset.kind = v.kind;
  }

  /** Time of the data: hh:mm (hh:mm:ss while live) today in the exchange zone, with the date otherwise. */
  private asOfLabel(t: number | null, seconds: boolean): string {
    if (t === null) return '';
    const time = this.fmt.time(t);
    const hm = seconds ? time : time.slice(0, 5);
    const day = localDateKey(t, this.cal.zone);
    return day === localDateKey(Date.now(), this.cal.zone) ? hm : `${this.fmt.dateShort(day)}, ${time.slice(0, 5)}`;
  }

  /** Periodic re-evaluation: time alone can turn Live into Delayed; refreshes the diagnostics panel. */
  private tickStatus(): void {
    if (this.destroyed) return;
    this.renderStatus();
    this.diagPanel?.render(this.diagnostics(), this.statusView);
  }

  // =================================================================== manual price scale
  /** Intervals the integrator offers in the toolbar (`ui.intervals`); the current one is always kept. */
  private offeredIntervals(): Interval[] {
    const want = this.opts.ui?.intervals;
    if (!want?.length) return [...INTERVALS];
    return INTERVALS.filter((i) => want.includes(i) || i === this.interval);
  }

  private priceScaleEnabled(): boolean {
    return this.opts.ui?.priceScale !== false;
  }

  /** Units of the price axis: a manual range is meaningful only for the same series and scale mode. */
  private priceScaleKey(): string {
    return `${this.symbol}|${this.interval}|${this.mode()}|${this.anchor ? JSON.stringify(this.anchor) : ''}`;
  }

  private priceAxisAt(x: number, y: number): boolean {
    const L = this.layout;
    return this.priceScaleEnabled() && this.primary.length > 0 && x > L.plotW && y >= L.priceTop && y <= L.priceTop + L.priceH;
  }

  /** Axis drag / wheel: stretch (f > 1) or compress (f < 1) prices around the price under the pointer. */
  private scalePriceBy(f: number, y: number): void {
    if (!this.priceScaleEnabled() || !this.primary.length) return;
    const cur = this.manualPrice ?? { min: this.ps.min, max: this.ps.max };
    this.manualPrice = zoomPriceRange(cur, f, this.ps.fromY(y));
    this.manualPriceKey = this.priceScaleKey();
    this.dirtyBase = true;
    this.dirtyUi = true;
    this.schedule();
  }

  /** Plot drag while the price scale is manual: move prices with the pointer (TradingView-like). */
  private panPriceBy(dyPx: number): void {
    if (!this.manualPrice || this.ps.height <= 0) return;
    this.manualPrice = panPriceRange(this.manualPrice, (dyPx * (this.manualPrice.max - this.manualPrice.min)) / this.ps.height);
    this.dirtyBase = true;
    this.schedule();
  }

  private setPriceAuto(): void {
    if (!this.manualPrice) return;
    this.manualPrice = null;
    this.dirtyBase = true;
    this.dirtyUi = true;
    this.schedule();
  }

  /** "Auto" over the price axis: shown only while the scale is manual (the way back is where the change was made). */
  private renderPriceAuto(): void {
    const b = this.el.priceAuto;
    const on = !!this.manualPrice && this.manualPriceKey === this.priceScaleKey();
    b.hidden = !on;
    if (!on) return;
    const L = this.layout;
    b.style.top = `${Math.max(0, L.priceTop + L.priceH - 24)}px`;
    b.style.right = '4px';
  }

  /**
   * First-load indicator: the data provider's mark and a calm progress line. Shown only while
   * the very first series has no bars; it appears after a short CSS delay (a fast answer never
   * flashes it) and disappears the moment the chart has data. It never delays the chart.
   */
  private renderSplash(): void {
    const el = this.el.splash;
    const brand = this.source?.capabilities().brand;
    const show = !!this.source && this.dataState === 'loading' && this.primary.length === 0;
    if (!show) {
      if (!el.hidden) el.hidden = true;
      return;
    }
    if (el.hidden || el.dataset.brand !== (brand?.name ?? '')) {
      el.dataset.brand = brand?.name ?? '';
      clear(el);
      const mark = brand?.logoUrl
        ? this.brandMark(brand, 'tide-splash-logo')
        : brand
          ? h('span', { class: 'tide-splash-name' }, brand.name)
          : null;
      el.append(h('div', { class: 'tide-splash-inner' }, mark, h('div', { class: 'tide-splash-bar', 'aria-hidden': 'true' }, h('span')), h('div', { class: 'tide-splash-text' }, this.t('ui.loadingData'))));
      el.hidden = false;
    }
  }

  /** Provider logo, original files only: the light-background file, plus its dark-background twin if given (CSS picks by theme). */
  private brandMark(brand: { name: string; logoUrl?: string; logoUrlOnDark?: string }, cls: string): HTMLElement {
    const light = h('img', { class: `${cls} tide-logo-light`, src: brand.logoUrl!, alt: brand.name, decoding: 'async' });
    if (!brand.logoUrlOnDark) return light;
    const dark = h('img', { class: `${cls} tide-logo-dark`, src: brand.logoUrlOnDark, alt: '', 'aria-hidden': 'true', decoding: 'async' });
    return h('span', { class: 'tide-logo' }, light, dark);
  }

  private renderAttribution(): void {
    const el = this.el.attribution;
    const brand = this.source?.capabilities().brand;
    const sig = brand ? `${brand.name}|${brand.logoUrl ?? ''}|${brand.logoUrlOnDark ?? ''}` : '';
    if (el.dataset.sig === sig) return;
    el.dataset.sig = sig;
    clear(el);
    el.hidden = !brand;
    if (!brand) return;
    el.append(
      h('span', { class: 'tide-muted' }, this.t('status.attribution')),
      h(
        'a',
        { class: 'tide-attr-link', href: brand.href, target: '_blank', rel: 'noopener noreferrer' },
        brand.logoUrl ? this.brandMark(brand, 'tide-attr-logo') : brand.name,
      ),
    );
  }

  private renderContext(): void {
    const inst = this.instruments.find((i) => i.symbol === this.symbol);
    const caps = this.source?.capabilities();
    const parts = [
      inst ? `${inst.exchange}` : null,
      this.cal.spec.open === '00:00' && this.cal.spec.close === '24:00' && !this.cal.spec.weekend.length ? this.t('context.allDay') : this.t('context.regular'),
      this.cal.timezone,
      inst?.currency ?? null,
    ].filter(Boolean);
    void caps;
    const c = this.el.context;
    clear(c);
    c.append(h('span', {}, parts.join(' · ')));
    if (this.anchor && this.anchorState?.ok) {
      c.append(h('span', { class: 'tide-anchor-chip' }, this.t('context.anchorChip', { time: this.closeLabel(this.anchorState.barT!) })));
    }
  }

  private notify(n: Notice): void {
    const i = this.notices.findIndex((x) => x.id === n.id);
    if (i >= 0) this.notices[i] = n;
    else this.notices.push(n);
    if (this.notices.length > 4) this.notices.shift();
    if (n.ttlMs) {
      this.res.timeout(() => {
        if (this.notices.some((x) => x.id === n.id && x.text === n.text)) this.dismiss(n.id);
      }, n.ttlMs);
    }
    this.dirtyUi = true;
    this.schedule();
  }

  private dismiss(id: string): void {
    const n = this.notices.length;
    this.notices = this.notices.filter((x) => x.id !== id);
    if (n !== this.notices.length) {
      this.dirtyUi = true;
      this.schedule();
    }
  }

  private renderNotices(): void {
    const box = this.el.notices;
    const sig = JSON.stringify(this.notices.map((n) => [n.id, n.text, n.tone, n.actions?.map((a) => a.label)]));
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    clear(box);
    for (const n of this.notices) {
      box.append(
        h(
          'div',
          { class: `tide-notice tide-${n.tone}` },
          h('span', {}, n.text),
          ...(n.actions ?? []).map((a, k) => h('button', { class: 'tide-link', type: 'button', 'data-notice': n.id, 'data-action': k }, a.label)),
          h('button', { class: 'tide-x', type: 'button', 'data-notice': n.id, 'data-action': -1, 'aria-label': this.t('common.hide') }, '×'),
        ),
      );
    }
  }

  private legendText(i: number): string {
    const b = this.primary.bars[i];
    if (!b) return '';
    const d = this.priceDecimals();
    return (
      this.t('ui.legendBar', { symbol: this.symbol, time: this.fmt.barTime(b.t, this.interval), o: this.fmt.price(b.o, d), h: this.fmt.price(b.h, d), l: this.fmt.price(b.l, d), c: this.fmt.price(b.c, d), v: this.fmt.volume(b.v) }) +
      (b.provisional ? this.t('ui.legendBarForming') : '')
    );
  }

  private renderLegend(): void {
    const lg = this.el.legend;
    const bars = this.primary.bars;
    const i = this.crosshair?.index ?? bars.length - 1;
    const b = bars[i];
    clear(lg);
    if (!b) return;
    const d = this.priceDecimals();
    lg.append(
      h(
        'div',
        { class: 'tide-lg-head' },
        h('strong', {}, this.symbol),
        ` ${this.fmt.barTime(b.t, this.interval)}`,
        b.provisional && this.crosshair ? h('span', { class: 'tide-badge tide-forming' }, this.t('common.forming')) : null,
        this.crosshair?.pinned ? h('span', { class: 'tide-badge' }, this.t('common.pinned')) : null,
      ),
    );
    if (this.mode() === 'percent') {
      const lines = this.lines();
      const vals = lines.map((l) => l.valueAt(i));
      const rows = lines.map((l, k) => {
        const sym = l.label;
        const st = sym === this.symbol ? this.primary : this.compare.get(sym);
        const raw = st ? valueAt(st.bars, b.t) : null;
        return h(
          'div',
          { class: 'tide-lg-row' },
          h('span', { class: 'tide-swatch', 'data-shape': l.marker, style: `--c:${l.color}`, 'aria-hidden': 'true' }),
          h('span', {}, sym),
          h('span', { class: 'tide-num' }, Number.isFinite(vals[k]) ? this.fmt.pct(vals[k]) : this.missingLabel(sym, b.t)),
          raw !== null ? h('span', { class: 'tide-num tide-muted' }, this.fmt.price(raw, d)) : null,
        );
      });
      lg.append(...rows);
      if (lines.length >= 2) {
        const sp = spreadPP(vals[0], vals[1]);
        lg.append(h('div', { class: 'tide-lg-row tide-spread' }, `${lines[0].label} − ${lines[1].label}: `, h('span', { class: 'tide-num' }, this.fmt.pp(sp))));
      }
      const st = this.anchorState!;
      const closedSyms = (st.symbols ?? []).filter((_, k) => k > 0 && st.asOf?.[k] != null);
      const closedTail = closedSyms.length ? this.t('legend.closedTail', { symbols: closedSyms.join(', ') }) : '';
      lg.append(h('div', { class: 'tide-lg-row tide-muted' }, this.t('legend.fromBase', { time: `${this.closeLabel(st.barT!)}${closedTail}` })));
    } else {
      lg.append(
        h(
          'div',
          { class: 'tide-lg-row tide-ohlc' },
          ...(
            [
              ['O', b.o],
              ['H', b.h],
              ['L', b.l],
              ['C', b.c],
            ] as [string, number][]
          ).map(([k, v]) => h('span', {}, h('span', { class: 'tide-muted' }, `${k} `), h('span', { class: 'tide-num' }, this.fmt.price(v, d)))),
          this.volumeKnown() ? h('span', {}, h('span', { class: 'tide-muted' }, 'V '), h('span', { class: 'tide-num' }, this.fmt.volume(b.v))) : null,
        ),
      );
      if (this.compareSymbols.length && this.anchor && !this.anchorState?.ok) {
        lg.append(h('div', { class: 'tide-lg-row tide-warn-text' }, this.t('legend.comparePaused')));
      } else if (this.compareSymbols.length && this.scale === 'price') {
        for (const s of this.compareSymbols) {
          const v = valueAt(this.compare.get(s)?.bars ?? [], b.t);
          lg.append(h('div', { class: 'tide-lg-row' }, h('span', {}, s), h('span', { class: 'tide-num tide-muted' }, v !== null ? this.fmt.price(v, d) : this.missingLabel(s, b.t))));
        }
      }
    }
    const gap = this.gaps.find((g) => indexAtOrBefore(bars, g.from) === i - 1);
    if (gap) lg.append(h('div', { class: 'tide-lg-row tide-warn-text' }, this.t('legend.gapBefore', { n: gap.count })));
  }

  // ---- event card
  // ---- event card (component: components/eventCard.ts)
  private renderCard(): void {
    const ev = this.events.find((e) => e.id === this.openEventId);
    if (!ev || !this.eventsEnabled || this.ecOpen) return this.card.hide();
    const daily = this.eventDaily?.bars ?? [];
    const idx = this.eventIndex(ev);
    const x = idx >= 0 ? this.ts.indexToX(idx) : this.layout.plotW / 2;
    const cardW = Math.min(420, this.layout.plotW - 16);
    this.card.place(Math.max(8, Math.min(this.layout.plotW - cardW - 8, x - cardW / 2)), cardW);
    const sig = [ev.id, daily.length, this.benchDaily?.length ?? 0, this.events.length, this.eventTypes.join(), idx].join('|');
    this.card.render(sig, () => this.cardModel(ev, daily));
  }

  private cardModel(ev: MarketEvent, daily: readonly Bar[]): EventCardModel {
    const mr = this.metricsOf(ev);
    const sm = matchSimilar(ev, this.events, (e) => this.metricsOf(e));
    const idx = this.eventIndex(ev);
    const same = idx >= 0 ? this.events.filter((e) => e.id !== ev.id && this.eventTypes.includes(e.type) && this.eventIndex(e) === idx) : [];
    return {
      id: ev.id,
      type: ev.type,
      story: this.eventStory(ev),
      aligned: alignEvent(ev, this.evCal()).ok,
      formulas: mr.ok ? explainMetrics(mr.m, ev, this.fmt, this.priceDecimals(), this.t) : [],
      similar: sm ? describeSimilar(sm, this.fmt, ev.type, this.t) : null,
      // labels only for the buttons the card shows (a story per event is not free)
      sameSession: same.map((e, i) => ({ id: e.id, type: e.type, label: i < 8 ? this.eventStory(e).short.split(' · ').slice(1, 3).join(' · ') || this.t(`type.${e.type}`) : '' })),
      drawSpark: daily.length
        ? (canvas) => {
            const tr = eventTrajectory(ev, daily, this.evCal(), { pre: -1, post: 3 });
            if (tr.ok) drawSparkline(canvas, 140, 36, this.dpr, this.theme, tr.points);
          }
        : undefined,
    };
  }

  // ---- historical reactions (component: components/eventCompare.ts)
  private ecSeries(): { series: EventSeries[]; rows: { ev: MarketEvent; tr: Trajectory; style: { color: string; dash: number[]; marker: SeriesLine['marker'] } }[] } {
    const colors = [this.theme.accent, this.theme.series2, this.theme.series3, this.theme.event];
    const rows = this.trajectories().map((x, k) => ({ ...x, style: { color: colors[k % colors.length], ...SERIES_STYLE[k % SERIES_STYLE.length] } }));
    const series: EventSeries[] = rows
      .filter((r) => r.tr.ok)
      .map((r) => ({ id: r.ev.id, label: r.ev.label ?? r.ev.date, points: r.tr.ok ? r.tr.points : [], ...r.style }));
    return { series, rows };
  }

  private renderEcPanel(): void {
    const show = this.ecPanel.show(this.ecOpen && this.eventsEnabled);
    this.el.stage.classList.toggle('tide-hidden', show);
    if (!show) return;
    const sig = JSON.stringify([this.ecIds, this.ecWindow, this.eventDaily?.bars.length ?? 0, this.benchDaily?.length ?? 0, this.events.length]);
    this.ecPanel.render(sig, () => this.ecModel(), { theme: this.theme, dpr: this.dpr });
  }

  private ecModel(): EventCompareModel {
    const focus = this.events.find((e) => e.id === this.ecIds[0]);
    const { rows } = this.ecSeries();
    const candidates = focus ? previousEvents(this.events, focus).filter((e) => !this.ecIds.includes(e.id)) : [];
    return {
      symbol: this.symbol,
      type: focus?.type ?? 'earnings',
      rows: rows.map((r) => ({ ...r, story: this.eventStory(r.ev), metrics: this.metricsOf(r.ev), focus: r.ev.id === this.ecIds[0] })),
      candidates: candidates.map((e) => ({ id: e.id, label: this.eventStory(e).short, disabled: !alignEvent(e, this.evCal()).ok })),
      canAdd: this.ecIds.length < 4,
      window: this.ecWindow,
      bench: this.benchSymbol,
      dailyLoaded: this.eventDaily !== null,
      volWindow: ENGINE_DEFAULTS.volWindow,
      fmt: this.fmt,
    };
  }

  /** Chart-only redraw of the panel (size / theme / dpr changes). */
  private renderEc(): void {
    if (this.ecOpen) this.renderEcPanel();
  }

  private announce(text: string): void {
    setText(this.el.sr, text);
  }
}

// ------------------------------------------------------------------ helpers
function lastOfficial(bars: readonly Bar[]): number | null {
  for (let i = bars.length - 1; i >= 0; i--) if (!bars[i].provisional) return bars[i].t;
  return null;
}

function lastIsProvisional(bars: readonly Bar[]): boolean {
  return Boolean(bars[bars.length - 1]?.provisional);
}


/** Convert a time-domain range between intervals (keys differ: instants vs date keys). */
export function convertRange(vp: Extract<ViewportSnapshot, { mode: 'range' }>, from: Interval, to: Interval, cal: SessionCalendar): ViewportSnapshot {
  const toDay = (t: number) => (isIntraday(from) ? localDateKey(t, cal.zone) : t);
  if (isIntraday(to)) {
    const a = isIntraday(from) ? vp.from : cal.sessionOpen(cal.isTradingDay(vp.from) ? vp.from : cal.nextTradingDay(vp.from));
    const lastDay = from === '1week' ? vp.to + 4 * 86400000 : toDay(vp.to);
    const b = isIntraday(from) ? vp.to : cal.sessionClose(cal.isTradingDay(lastDay) ? lastDay : cal.prevTradingDay(lastDay)) - 1;
    return { mode: 'range', from: a, to: b };
  }
  return { mode: 'range', from: toDay(vp.from), to: toDay(vp.to) };
}

export { isoDate };
