/**
 * TideChart — one embeddable chart instance. Orchestrates the pure core (series, scales,
 * normalization, event alignment), the data runtime (history paging, live stream,
 * reconciliation with generation guards), the Canvas renderer, interaction and persistence.
 * Integrators never see this class: they get the `Tide` facade from createTide().
 */
import type { Bar, ChartType, Instrument, Interval, MarketEvent, PriceObservation, TransportState, DataState, GapRecord } from '../core/types';
import { INTERVALS } from '../core/types';
import { SessionCalendar, type CalendarSpec } from '../core/calendar';
import { SeriesStore, indexAtOrBefore, indexOfTime, lowerBound } from '../core/series';
import { TimeScale } from '../core/timeScale';
import { PriceScale } from '../core/priceScale';
import { INTERVAL_LABEL, barDay, findGaps, isIntraday, barsPerSession, closeInstant } from '../core/timeframes';
import { commonBase, makeAnchor, pctChange, resolveAnchor, spreadPP, valueAt, type AnchorSpec } from '../core/normalize';
import { alignEvent, eventTrajectory, previousEvents, reactionSummary, type Trajectory } from '../core/events';
import { defaultSnapshot, parseSnapshot, type TideSnapshot, type ViewportSnapshot } from '../core/snapshot';
import { dateKey, isoDate, localDateKey } from '../core/time';
import { DataError, type DataSource, type HistoryResponse, type StreamMessage } from '../data/source';
import { SnapshotStore } from '../persistence/store';
import { ResourceTracker } from './resources';
import { readTheme, type ThemeColors } from '../render/theme';
import { makeFormatters, type Formatters } from '../render/format';
import {
  autoscale,
  computeLayout,
  drawChart,
  drawCrosshair,
  setupCanvas,
  type ChartFrame,
  type EventMark,
  type GapMark,
  type Layout,
  type SeriesLine,
} from '../render/chartRenderer';
import { drawEventChart, drawSparkline, eventGeom, type EventSeries } from '../render/eventChart';
import { drawOverview, type OverviewGeom } from '../render/overview';
import { attachGestures } from '../interaction/gestures';
import { h, add, clear, setText, isEditable } from '../ui/dom';
import type { DataStatus, TideDiagnostics, TideEventMap, TideEventName, TideOptions } from './types';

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
}

export class TideChart {
  readonly id = ++instanceSeq;
  private readonly opts: TideOptions;
  private readonly res = new ResourceTracker();
  private readonly source: DataSource | null;
  private readonly store: SnapshotStore | null;
  private readonly listeners = new Map<TideEventName, Set<(p: never) => void>>();
  private destroyed = false;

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
  private gaps: GapRecord[] = [];
  private repaired: { from: number; to: number; count: number }[] = [];
  private anchorState: AnchorState | null = null;
  private gen = 0;
  private eventsGen = 0;
  private liveOffs: (() => void)[] = [];
  private loadingMore = false;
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
  private ecHoverK: number | null = 0;
  private width = 0;
  private height = 0;
  private dpr = 1;
  private layout: Layout = computeLayout(0, 0, true, false);
  private theme!: ThemeColors;
  private fmt: Formatters;
  private renders = 0;
  private overlayRenders = 0;
  private dirtyBase = false;
  private dirtyOverlay = false;
  private dirtyUi = false;
  private frameId = -1;
  private saveTimer = -1;
  private rangeTimer = -1;
  private overviewGeom: OverviewGeom | null = null;

  // ---- DOM
  private readonly root: HTMLElement;
  private readonly el: Record<string, HTMLElement> = {};
  private readonly base: HTMLCanvasElement;
  private readonly overlay: HTMLCanvasElement;
  private readonly ovCanvas: HTMLCanvasElement;
  private readonly ecCanvas: HTMLCanvasElement;
  private sparkCanvas: HTMLCanvasElement | null = null;

  constructor(container: HTMLElement, opts: TideOptions) {
    this.opts = opts;
    this.source = opts.dataSource ?? null;
    this.store = opts.persistence ? new SnapshotStore(opts.persistence.key, opts.persistence.storage) : null;
    this.fmt = makeFormatters(opts.locale ?? 'ru-RU', 'UTC');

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
    this.cal = new SessionCalendar(this.source ? this.source.calendar(this.symbol) : (opts.calendar ?? UTC_24x7));
    this.fmt = makeFormatters(opts.locale ?? 'ru-RU', this.cal.timezone);
    this.primary = new SeriesStore(this.symbol, this.interval);

    // ---- DOM
    this.root = h('div', { class: 'tide', 'data-theme': opts.theme ?? 'auto' });
    this.base = h('canvas', { class: 'tide-canvas', 'aria-hidden': 'true' });
    this.overlay = h('canvas', { class: 'tide-canvas tide-overlay', 'aria-hidden': 'true' });
    this.ovCanvas = h('canvas', { class: 'tide-ov-canvas', 'aria-hidden': 'true' });
    this.ecCanvas = h('canvas', { class: 'tide-ec-canvas', 'aria-hidden': 'true' });
    this.buildDom();
    container.append(this.root);
    this.theme = readTheme(this.root);
    this.dpr = window.devicePixelRatio || 1;

    this.attachPlatform();
    if (restoredNote) {
      const n = restoredNote;
      queueMicrotask(() => this.emit('persistence', n));
      if (n.status === 'corrupted' || n.status === 'unavailable') this.notify({ id: 'persist', tone: 'warn', text: n.detail ?? 'Состояние не восстановлено.' });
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
      this.primary = new SeriesStore(this.symbol, interval);
      this.invalidate();
    }
    this.commit();
  }

  setChartType(t: ChartType): void {
    this.chartType = t;
    this.commit();
    this.invalidate();
  }

  setAnchorTime(time: number | null): void {
    if (time === null) {
      this.anchor = null;
      this.pickingAnchor = false;
      this.resolveAnchorState();
      this.commit();
      return;
    }
    const i = indexAtOrBefore(this.primary.bars, time);
    if (i >= 0) this.setAnchorAtIndex(i);
  }

  setEvents(events: MarketEvent[]): void {
    this.hostEvents = events.filter((e) => e && e.type === 'earnings' && /^\d{4}-\d{2}-\d{2}$/.test(e.date));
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
      this.recordError('ownership', 'setHistory игнорирован: данные принадлежат dataSource (ручной ввод не смешивается с автоматическим).');
      return;
    }
    if (spec?.symbol) this.symbol = spec.symbol;
    if (spec?.interval) this.interval = spec.interval;
    this.gen++;
    this.primary = new SeriesStore(this.symbol, this.interval);
    this.primary.mergeHistory(bars, true);
    this.primary.earliestReached = true;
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
      this.recordError('ownership', 'pushLiveUpdate игнорирован: поток принадлежит dataSource.');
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
    this.invalidate();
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
      generation: this.gen,
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.saveNow();
    this.destroyed = true;
    this.gen++;
    this.eventsGen++;
    this.liveOffs = [];
    this.res.dispose();
    this.root.remove();
    this.emit('destroy', {});
    this.listeners.clear();
    this.compare.clear();
    this.primary = new SeriesStore(this.symbol, this.interval);
    this.eventDaily = null;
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
    if (!this.instruments.some((i) => i.symbol === this.symbol) && this.instruments.length) {
      this.notify({ id: 'sym', tone: 'warn', text: `Сохранённый инструмент ${this.symbol} недоступен — открыт ${this.instruments[0].symbol}.` });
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
        this.notify({ id: 'cmp-drop', tone: 'info', text: `Сравнение с ${dropped.join(', ')} снято: этих инструментов нет в текущем источнике данных.` });
        this.commit();
      }
    }
    this.syncChrome();
    await this.loadSeries(vp);
  }

  private async fetch(symbol: string, interval: Interval, req: { endBefore?: number; range?: { from: number; to: number } }): Promise<HistoryResponse> {
    const ac = this.res.request();
    try {
      return await this.source!.loadHistory({ symbol, interval, limit: PAGE, ...req }, ac.signal);
    } finally {
      this.res.done(ac);
    }
  }

  /** (Re)load the primary series and comparisons. Late responses of older generations are ignored. */
  private async loadSeries(vp: ViewportSnapshot | null): Promise<void> {
    if (!this.source || this.destroyed) return;
    const gen = ++this.gen;
    for (const off of this.liveOffs) off();
    this.liveOffs = [];
    this.res.clearTimeout(this.reconcileTimer);
    this.reconcileFrom = null;
    this.primary = new SeriesStore(this.symbol, this.interval);
    this.compare = new Map(this.compareSymbols.map((s) => [s, new SeriesStore(s, this.interval)]));
    this.gaps = [];
    this.repaired = [];
    this.crosshair = null;
    this.dataState = 'loading';
    this.dismiss('load-error');
    this.dismiss('range');
    this.syncChrome();
    this.emitData();
    this.invalidate();
    const symbol = this.symbol;
    const interval = this.interval;
    let resp: HistoryResponse;
    try {
      const [p, ...cs] = await Promise.all([
        this.fetch(symbol, interval, {}),
        ...this.compareSymbols.map((s) => this.fetch(s, interval, {}).catch((e) => e as Error)),
      ]);
      if (gen !== this.gen) {
        this.staleIgnored++;
        return;
      }
      resp = p;
      this.primary.mergeHistory(p.bars, true);
      this.primary.earliestReached = p.earliestReached;
      cs.forEach((r, k) => {
        const st = this.compare.get(this.compareSymbols[k]);
        if (!st) return;
        if (r instanceof Error) this.notify({ id: `cmp-${st.symbol}`, tone: 'warn', text: `${st.symbol}: история не загружена (${r.message}).` });
        else {
          st.mergeHistory(r.bars, true);
          st.earliestReached = r.earliestReached;
        }
      });
    } catch (e) {
      if (gen !== this.gen) {
        this.staleIgnored++;
        return;
      }
      if (e instanceof DataError && e.kind === 'aborted') return;
      this.dataState = 'error';
      const msg = (e as Error).message;
      this.recordError('history', msg);
      this.notify({
        id: 'load-error',
        tone: 'error',
        text: `История не загружена: ${msg}`,
        actions: [{ label: 'Повторить', run: () => void this.loadSeries(vp) }],
      });
      this.emitData();
      this.invalidate();
      return;
    }
    this.asOf = resp.asOf;
    this.reconciledUntil = lastOfficial(this.primary.bars);
    this.afterDataChange();
    // ---- viewport
    if (vp?.mode === 'range') {
      await this.ensureCovered(vp.from, gen);
      if (gen !== this.gen) return;
      if (this.primary.length && vp.to < this.primary.bars[0].t) {
        this.notify({
          id: 'range',
          tone: 'info',
          text: `Для интервала ${INTERVAL_LABEL[this.interval]} история доступна с ${this.fmt.barTime(this.primary.bars[0].t, this.interval)}. Показан ближайший доступный период.`,
        });
        this.ts.width = this.layout.plotW;
        this.ts.setVisibleIndices(0, Math.min(this.primary.length - 1, this.defaultBars()));
        this.followLive = false;
      } else this.setRangeView(vp.from, vp.to);
    } else this.setLiveView(vp?.mode === 'live' ? vp.bars : this.defaultBars());
    // ---- anchor (may need older history; never re-based to the first visible bar)
    await this.ensureAnchorCovered(gen);
    if (gen !== this.gen) return;
    this.resolveAnchorState();
    this.dataState = this.market === 'closed' ? 'market_closed' : lastIsProvisional(this.primary.bars) ? 'forming' : 'history';
    this.subscribeLive(gen);
    if (this.eventsEnabled) void this.loadEventDaily();
    this.emitData();
    if (!this.readyEmitted) {
      this.readyEmitted = true;
      this.emit('ready', { symbol: this.symbol, interval: this.interval });
    }
    this.emitRange();
    this.invalidate();
  }

  private async reloadCompare(): Promise<void> {
    const gen = this.gen;
    const syms = this.compareSymbols;
    const next = new Map<string, SeriesStore>();
    for (const s of syms) next.set(s, this.compare.get(s) ?? new SeriesStore(s, this.interval));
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
          this.notify({ id: `cmp-${s}`, tone: 'warn', text: `${s}: история не загружена (${(e as Error).message}).` });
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
        const prev = this.transport;
        if (sym !== this.symbol) break; // one transport per source; follow the primary lease
        this.transport = msg.state;
        if (msg.state === 'open' && (prev === 'retrying' || prev === 'offline')) {
          this.notify({ id: 'net', tone: 'info', text: 'Соединение восстановлено. Сверяю пропущенный участок с историей…' });
          this.requestReconcile(this.reconciledUntil ?? this.primary.last()?.t ?? 0, 50);
        }
        if (msg.state === 'offline' || msg.state === 'retrying') {
          this.notify({
            id: 'net',
            tone: 'warn',
            text:
              msg.state === 'offline'
                ? 'Соединение потеряно. Загруженные данные доступны; новые свечи не придумываются.'
                : `Переподключение… попытка ${msg.attempt ?? 1}${msg.retryInMs ? `, через ${(msg.retryInMs / 1000).toFixed(1)} с` : ''}`,
          });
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
        if (!msg.ok) this.notify({ id: `sub-${msg.symbol}`, tone: 'warn', text: `Подписка ${msg.symbol} отклонена: ${msg.detail ?? 'нет доступа'}` });
        break;
    }
  }

  private handlePrice(store: SeriesStore, obs: PriceObservation): void {
    const before = store.length;
    const out = store.applyObservation(obs, this.cal);
    if (out.kind === 'duplicate' || out.kind === 'outside-session') return;
    this.lastUpdateAt = Date.now();
    this.asOf = Math.max(this.asOf ?? 0, obs.time);
    if (out.kind === 'new-bar') {
      if (store === this.primary && this.followLive && store.length > before) this.ts.shift(store.length - before);
      // the previous bar just closed → verify it against official history
      const prev = store.bars[store.length - 2];
      if (prev?.provisional) this.requestReconcile(prev.t, 1500);
      if (out.streamGapFrom !== undefined) {
        this.notify({ id: 'stream-gap', tone: 'warn', text: 'В потоке пропуск: часть интервалов не получена. Запрашиваю историю для сверки…' });
        this.requestReconcile(out.streamGapFrom, 300);
      }
      if (store === this.primary) this.afterDataChange();
    } else if (out.kind === 'stale-official') {
      this.requestReconcile(out.t, 1500);
    }
    if (this.dataState !== 'reconciling' && this.dataState !== 'market_closed') this.dataState = 'forming';
    if (store === this.primary || this.mode() === 'percent') {
      this.dirtyBase = true;
      this.dirtyUi = true;
      this.schedule();
    }
  }

  private requestReconcile(fromT: number, delay: number): void {
    if (!this.source) return;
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
      const all = [this.primary, ...this.compare.values()];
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
          text: `История дополнена: восстановлено баров — ${n} (${this.fmt.barTime(fixed[0].from, this.interval)} – ${this.fmt.barTime(fixed[fixed.length - 1].to, this.interval)}). Тики внутри баров не восстанавливаются.`,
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
    try {
      const r = await this.fetch(this.symbol, this.interval, { endBefore: this.primary.bars[0].t });
      if (gen !== this.gen) {
        this.staleIgnored++;
        return false;
      }
      const m = this.keepCrosshairBar(() => this.primary.mergeHistory(r.bars, true));
      this.primary.earliestReached = r.earliestReached;
      this.ts.shift(m.prepended); // same bars stay under the same pixels; anchor untouched
      const first = this.primary.bars[0].t;
      for (const st of this.compare.values()) {
        let guard = 0;
        while (st.length && st.bars[0].t > first && !st.earliestReached && guard++ < 10) {
          const c = await this.fetch(st.symbol, this.interval, { endBefore: st.bars[0].t });
          if (gen !== this.gen) return false;
          st.mergeHistory(c.bars, true);
          st.earliestReached = c.earliestReached;
        }
      }
      this.afterDataChange();
      this.resolveAnchorState();
      return m.prepended > 0;
    } catch (e) {
      if (gen !== this.gen || (e instanceof DataError && e.kind === 'aborted')) return false;
      this.loadMoreBlockedUntil = Date.now() + 3000;
      this.recordError('history-page', (e as Error).message);
      this.notify({ id: 'page', tone: 'warn', text: `Не удалось загрузить более раннюю историю: ${(e as Error).message}` });
      return false;
    } finally {
      if (gen === this.gen) {
        this.loadingMore = false;
        this.invalidate();
      }
    }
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
    const { from } = this.ts.visibleRange();
    if (from < 40) void this.loadMore(this.gen);
  }

  private afterDataChange(): void {
    this.gaps = findGaps(this.primary.bars, this.interval, this.cal);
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
      text: 'Выберите базу сравнения: нажмите на свечу (или клавиша A на выделенной). База не сдвигается при прокрутке и масштабе.',
      actions: [
        { label: 'База = последняя видимая', run: () => this.setAnchorAtIndex(Math.min(this.primary.length - 1, this.ts.visibleRange().to)) },
        { label: 'Отмена', run: () => this.cancelPick() },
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
    this.announce(`База сравнения закреплена: close ${this.fmt.barTime(bar.t, this.interval)}`);
  }

  private resolveAnchorState(): void {
    const prev = JSON.stringify(this.anchorState);
    if (!this.anchor) {
      this.anchorState = null;
      this.dismiss('anchor');
    } else {
      const r = resolveAnchor(this.anchor, this.interval, this.cal);
      if (!r.ok) {
        this.anchorState = { ok: false, barT: null, bases: [], shifted: false, detail: r.detail };
        this.notify({
          id: 'anchor',
          tone: 'warn',
          text: `База (close ${this.closeLabel(this.anchor.originBarT, this.anchor.originInterval)}, ${INTERVAL_LABEL[this.anchor.originInterval]}) не представима на ${INTERVAL_LABEL[this.interval]}: ${r.detail} Показаны абсолютные цены; база сохранена.`,
          actions: [
            { label: `Вернуться на ${INTERVAL_LABEL[this.anchor.originInterval]}`, run: () => this.setTimeframe(this.anchor!.originInterval) },
            { label: 'Новая база', run: () => this.startAnchorPick() },
          ],
        });
      } else {
        const series = [this.primary.bars, ...this.compareSymbols.map((s) => this.compare.get(s)?.bars ?? [])];
        const cb = commonBase(series, r.barT);
        if (cb.ok) {
          this.anchorState = { ok: true, barT: cb.barT, bases: cb.bases, shifted: cb.shifted };
          if (cb.shifted) {
            this.notify({
              id: 'anchor',
              tone: 'info',
              text: `Выбранная база close ${this.closeLabel(r.barT)} есть не у всех рядов. Общая допустимая база: close ${this.closeLabel(cb.barT)} (ближайшая более ранняя; будущие котировки не используются).`,
            });
          } else this.dismiss('anchor');
        } else {
          this.anchorState = { ok: false, barT: r.barT, bases: [], shifted: false, detail: cb.detail };
          const loading = cb.reason === 'not-loaded' && !this.primary.earliestReached;
          // never shift the base implicitly: propose the nearest earlier common observation
          const proposal = cb.reason === 'no-common-observation' ? commonBase(series, r.barT, 10) : null;
          const all: [string, readonly Bar[]][] = [
            [this.symbol, this.primary.bars],
            ...this.compareSymbols.map((s): [string, readonly Bar[]] => [s, this.compare.get(s)?.bars ?? []]),
          ];
          const missing = all.filter(([, b]) => indexOfTime(b, r.barT) < 0).map(([s]) => s);
          const first = this.primary.bars[0]?.t;
          const beforeHistory = first !== undefined && r.barT < first && this.primary.earliestReached;
          const where = `close ${this.closeLabel(r.barT)}`;
          const actions: Notice['actions'] = [];
          if (proposal && proposal.ok) actions.push({ label: `Использовать close ${this.closeLabel(proposal.barT)}`, run: () => this.setAnchorTime(proposal.barT) });
          if (this.anchor.originInterval !== this.interval)
            actions.push({ label: `Вернуться на ${INTERVAL_LABEL[this.anchor.originInterval]}`, run: () => this.setTimeframe(this.anchor!.originInterval) });
          actions.push({ label: 'Новая база', run: () => this.startAnchorPick() });
          this.notify({
            id: 'anchor',
            tone: loading ? 'info' : 'warn',
            text: loading
              ? 'База раньше загруженной истории — догружаю…'
              : beforeHistory
                ? `База (${where}) раньше доступной истории ${INTERVAL_LABEL[this.interval]}: данные начинаются с ${this.fmt.barTime(first, this.interval)}. Показаны абсолютные цены; база сохранена.`
                : `Нет общей базы на ${where}${missing.length ? ` (нет бара: ${missing.join(', ')})` : ''}. Будущие котировки не используются.`,
            actions,
          });
          if (loading) {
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
      const base = st.bases[k + 1];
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
    const ac = this.res.request();
    try {
      const evs = this.hostEvents ? this.hostEvents.filter((e) => e.symbol === symbol) : await this.source.loadEvents(symbol, ac.signal);
      if (gen !== this.eventsGen || symbol !== this.symbol) return void this.staleIgnored++;
      this.events = evs.sort((a, b) => (a.date < b.date ? -1 : 1));
      const st = new SeriesStore(symbol, '1day');
      let r = await this.source.loadHistory({ symbol, interval: '1day', limit: 5000 }, ac.signal);
      if (gen !== this.eventsGen) return void this.staleIgnored++;
      st.mergeHistory(r.bars, true);
      // page back only as far as the oldest event needs (base session + a margin), not the whole history
      const need = this.events.length ? this.cal.shiftTradingDays(dateKey(this.events[0].date), -15) : Infinity;
      let guard = 0;
      while (!r.earliestReached && st.length && st.bars[0].t > need && guard++ < 10) {
        r = await this.source.loadHistory({ symbol, interval: '1day', limit: 5000, endBefore: st.bars[0].t }, ac.signal);
        if (gen !== this.eventsGen) return void this.staleIgnored++;
        st.mergeHistory(r.bars, true);
      }
      this.eventDaily = st;
      this.dismiss('events');
      if (!this.events.length) this.notify({ id: 'events', tone: 'info', text: `Для ${symbol} нет событий earnings в источнике.` });
    } catch (e) {
      if (gen !== this.eventsGen || (e instanceof DataError && e.kind === 'aborted')) return;
      this.notify({
        id: 'events',
        tone: 'error',
        text: `События не загружены: ${(e as Error).message}`,
        actions: [{ label: 'Повторить', run: () => void this.loadEventDaily() }],
      });
    } finally {
      this.res.done(ac);
    }
    this.invalidate();
  }

  /** "Q3 FY26 · 2026-10-29" when the source labels the event, otherwise just the date. */
  private eventName(e: MarketEvent): string {
    return e.label && e.label !== e.date ? `${e.label} · ${e.date}` : e.date;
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
    const out: EventMark[] = [];
    for (const e of this.events) {
      const index = this.eventIndex(e);
      if (index < 0) continue;
      out.push({ index, id: e.id, selected: e.id === this.openEventId || this.ecIds.includes(e.id), excluded: !alignEvent(e, this.cal).ok });
    }
    return out;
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
      .filter((e) => alignEvent(e, this.cal).ok)
      .slice(0, 2);
    this.ecIds = [ev.id, ...prev.map((e) => e.id)];
    this.ecOpen = true;
    this.ecHoverK = 0;
    this.emitEc();
    this.commit();
    this.invalidate();
    queueMicrotask(() => this.el.ecCanvasWrap?.focus());
  }

  private trajectories(): { ev: MarketEvent; tr: Trajectory }[] {
    const daily = this.eventDaily?.bars ?? [];
    return this.ecIds
      .map((id) => this.events.find((e) => e.id === id))
      .filter((e): e is MarketEvent => Boolean(e))
      .map((ev) => ({ ev, tr: eventTrajectory(ev, daily, this.cal, this.ecWindow) }));
  }

  private jumpToEvent(id: string): void {
    const ev = this.events.find((e) => e.id === id);
    if (!ev) return;
    const a = alignEvent(ev, this.cal);
    const center = a.ok ? a.react : dateKey(ev.date);
    const from = this.cal.shiftTradingDays(center, -20);
    const to = this.cal.shiftTradingDays(center, 20);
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
    const i0 = Math.min(bars.length - 1, lowerBound(bars, from));
    const i1 = Math.max(i0, indexAtOrBefore(bars, to));
    this.ts.setVisibleIndices(i0, i1);
    this.followLive = false;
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
      this.notify({ id: 'persist', tone: 'warn', text: 'Состояние исследования не сохранено на устройстве (хранилище недоступно). Работа продолжается в памяти.' });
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
  invalidate(): void {
    this.dirtyBase = true;
    this.dirtyOverlay = true;
    this.dirtyUi = true;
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
      if (this.dirtyBase) this.renderBase();
      if (this.dirtyOverlay || this.dirtyBase) this.renderOverlay();
      if (this.dirtyUi) this.renderUi();
    } catch (e) {
      this.recordError('render', (e as Error).message);
    }
    this.dirtyBase = this.dirtyOverlay = this.dirtyUi = false;
  }

  private priceDecimals(): number {
    const last = this.primary.last()?.c ?? 100;
    return last >= 1000 ? 2 : last >= 1 ? 2 : 4;
  }

  private renderBase(): void {
    if (this.width <= 0 || this.height <= 0) return;
    this.renders++;
    const L = (this.layout = computeLayout(this.width, this.height, this.panels.volume && this.opts.features?.volume !== false, this.eventsEnabled));
    this.ts.width = L.plotW;
    if (this.primary.length) this.ts.clampTo(this.primary.length);
    this.ps.top = L.priceTop;
    this.ps.height = L.priceH;
    const mode = this.mode();
    const lines = mode === 'percent' ? this.lines() : [];
    const range = autoscale({ bars: this.primary.bars, ts: this.ts, mode, lines, chartType: this.chartType });
    this.ps.setRange(range);
    const ctx = setupCanvas(this.base, this.width, this.height, this.dpr);
    const gaps: GapMark[] = this.gaps.map((g) => ({ after: indexAtOrBefore(this.primary.bars, g.from), count: g.count }));
    for (const r of this.repaired) gaps.push({ after: indexAtOrBefore(this.primary.bars, r.from) - 0, count: r.count, repaired: true });
    const anchorIndex = this.anchorState?.barT !== null && this.anchorState?.barT !== undefined ? indexOfTime(this.primary.bars, this.anchorState.barT) : null;
    const frame: ChartFrame = {
      layout: L,
      dpr: this.dpr,
      theme: this.theme,
      fmt: this.fmt,
      interval: this.interval,
      chartType: this.chartType,
      bars: this.primary.bars,
      ts: this.ts,
      ps: this.ps,
      mode,
      lines,
      volume: L.volH > 0,
      gaps: gaps.filter((g) => !g.repaired),
      events: this.eventMarks(),
      anchorIndex: anchorIndex !== null && anchorIndex >= 0 ? anchorIndex : null,
      anchorLabel: this.anchorState?.ok ? 'База' : null,
      showLastPrice: true,
      loadingLeft: this.loadingMore,
      historyStart: this.primary.earliestReached,
      priceDecimals: this.priceDecimals(),
      watermark: this.primary.length === 0 ? (this.dataState === 'loading' ? 'Загрузка…' : this.dataState === 'error' ? 'Нет данных' : 'Нет данных в этом диапазоне') : null,
    };
    drawChart(ctx, frame);
    if (this.panels.overview && this.opts.features?.overview !== false) this.renderOverview();
    if (this.ecOpen) this.renderEc();
  }

  private renderOverlay(): void {
    if (this.width <= 0 || this.height <= 0) return;
    this.overlayRenders++;
    const ctx = setupCanvas(this.overlay, this.width, this.height, this.dpr);
    const c = this.crosshair;
    const bar = c ? this.primary.bars[c.index] : undefined;
    drawCrosshair(ctx, {
      layout: this.layout,
      dpr: this.dpr,
      theme: this.theme,
      fmt: this.fmt,
      interval: this.interval,
      ts: this.ts,
      ps: this.ps,
      mode: this.mode(),
      index: c && bar ? c.index : null,
      y: c?.y ?? null,
      barT: bar?.t ?? null,
      pinned: c?.pinned ?? false,
      priceDecimals: this.priceDecimals(),
      pickingAnchor: this.pickingAnchor,
    });
    this.renderLegend();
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
    e.symbol = h('select', { class: 'tide-select tide-symbol', 'aria-label': 'Инструмент' });
    e.quote = h('div', { class: 'tide-quote', 'aria-live': 'off' });
    e.intervals = h('div', { class: 'tide-seg', role: 'radiogroup', 'aria-label': 'Интервал свечи' });
    for (const i of INTERVALS) {
      e.intervals.append(h('button', { class: 'tide-seg-btn', role: 'radio', 'data-interval': i, 'aria-checked': 'false', type: 'button' }, INTERVAL_LABEL[i]));
    }
    e.intervalSelect = h('select', { class: 'tide-select tide-interval-select', 'aria-label': 'Интервал свечи' });
    for (const i of INTERVALS) e.intervalSelect.append(h('option', { value: i }, INTERVAL_LABEL[i]));
    e.chartType = h('button', { class: 'tide-btn tide-icon-btn', type: 'button', 'aria-label': 'Тип графика', title: 'Свечи / линия' });
    e.compareBtn = h('button', { class: 'tide-btn', type: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': 'false' }, 'Compare');
    e.eventsBtn = h('button', { class: 'tide-btn', type: 'button', 'aria-pressed': 'false' }, 'Events');
    e.status = h('div', { class: 'tide-status', role: 'status' });
    e.moreBtn = h('button', { class: 'tide-btn tide-icon-btn', type: 'button', 'aria-label': 'Ещё', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, '⋯');
    e.bar = h(
      'div',
      { class: 'tide-bar' },
      h('div', { class: 'tide-bar-main' }, e.symbol, e.quote),
      h('div', { class: 'tide-bar-tools' }, e.intervals, e.intervalSelect, e.chartType, e.compareBtn, e.eventsBtn, e.moreBtn),
      e.status,
    );
    e.context = h('div', { class: 'tide-context' });
    e.legend = h('div', { class: 'tide-legend' });
    e.notices = h('div', { class: 'tide-notices', 'aria-live': 'polite' });
    e.card = h('div', { class: 'tide-card', role: 'dialog', 'aria-label': 'Событие', hidden: true });
    e.popover = h('div', { class: 'tide-popover', role: 'dialog', hidden: true });
    e.stage = h(
      'div',
      {
        class: 'tide-stage',
        tabindex: '0',
        role: 'group',
        'aria-roledescription': 'финансовый график',
        'aria-label': 'График. Стрелки — точки, Shift+стрелки — сдвиг, +/− — масштаб, A — база, E — события, Home — к последним, ? — клавиши',
      },
      this.base,
      this.overlay,
      e.legend,
      e.notices,
      e.card,
    );
    e.ecCanvasWrap = h('div', { class: 'tide-ec-canvas-wrap', tabindex: '0', 'aria-label': 'Сравнение реакций: стрелки меняют сессию' }, this.ecCanvas);
    e.ec = h('section', { class: 'tide-ec', hidden: true, 'aria-label': 'Сравнение реакций на события' });
    e.overview = h('div', { class: 'tide-overview' }, this.ovCanvas);
    e.backBtn = h('button', { class: 'tide-btn tide-small', type: 'button', title: 'Предыдущий вид (B)' }, '← Вид');
    e.resetBtn = h('button', { class: 'tide-btn tide-small', type: 'button', title: 'К последним данным (Home)' }, 'К последним');
    e.nav = h('div', { class: 'tide-nav' }, e.backBtn, e.overview, e.resetBtn);
    e.sr = h('div', { class: 'tide-sr', 'aria-live': 'polite' });
    e.help = h('div', { class: 'tide-popover tide-help', role: 'dialog', 'aria-label': 'Клавиши', hidden: true });
    this.root.append(e.bar, e.context, h('div', { class: 'tide-body' }, e.stage, e.ec), e.nav, e.popover, e.help, e.sr);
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
      const i = INTERVALS.indexOf(this.interval) + (ev.key === 'ArrowRight' ? 1 : -1);
      const next = INTERVALS[(i + INTERVALS.length) % INTERVALS.length];
      this.setTimeframe(next);
      (e.intervals.querySelector(`[data-interval="${next}"]`) as HTMLElement)?.focus();
    });
    r.listen(e.intervalSelect, 'change', () => this.setTimeframe((e.intervalSelect as HTMLSelectElement).value as Interval));
    r.listen(e.chartType, 'click', () => this.setChartType(this.chartType === 'candles' ? 'line' : 'candles'));
    r.listen(e.compareBtn, 'click', () => this.togglePopover('compare'));
    r.listen(e.eventsBtn, 'click', () => this.toggleEvents());
    r.listen(e.moreBtn, 'click', () => this.togglePopover('more'));
    r.listen(e.backBtn, 'click', () => this.back());
    r.listen(e.resetBtn, 'click', () => this.resetView());
    r.listen(e.notices, 'click', (ev: Event) => {
      const b = (ev.target as HTMLElement).closest('button[data-notice]') as HTMLElement | null;
      if (!b) return;
      const n = this.notices.find((x) => x.id === b.dataset.notice);
      if (!n) return;
      const idx = Number(b.dataset.action);
      if (idx >= 0) n.actions?.[idx]?.run();
      else this.dismiss(n.id);
    });
    r.listen(e.card, 'click', (ev: Event) => this.onCardClick(ev));
    r.listen(e.popover, 'click', (ev: Event) => this.onPopoverClick(ev));
    r.listen(e.popover, 'change', (ev: Event) => this.onPopoverChange(ev));
    r.listen(e.ec, 'click', (ev: Event) => this.onEcClick(ev));
    r.listen(e.ec, 'change', (ev: Event) => this.onEcChange(ev));
    r.listen(e.help, 'click', (ev: Event) => {
      if ((ev.target as HTMLElement).closest('[data-close]')) this.closeLayer();
    });
    // outside click closes popovers
    r.listen(document, 'pointerdown', (ev: Event) => {
      const t = ev.target as Node;
      if (!e.popover.hidden && !e.popover.contains(t) && t !== e.compareBtn && t !== e.moreBtn) this.closePopover(false);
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
      tap: (x, y, type) => this.onTap(x, y, type),
      doubleTap: () => this.resetView(),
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

    // event compare canvas
    const ecPick = (ev: PointerEvent) => {
      const rect = this.ecCanvas.getBoundingClientRect();
      const g = eventGeom(rect.width, rect.height, Math.min(-1, this.ecWindow.pre), this.ecWindow.post);
      this.ecHoverK = g.kAt(ev.clientX - rect.left);
      this.renderEc();
    };
    r.listen(this.ecCanvas, 'pointermove', ecPick);
    r.listen(this.ecCanvas, 'pointerdown', ecPick);
    r.listen(e.ecCanvasWrap, 'keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
        ev.preventDefault();
        const k = (this.ecHoverK ?? 0) + (ev.key === 'ArrowRight' ? 1 : -1);
        this.ecHoverK = Math.max(Math.min(-1, this.ecWindow.pre), Math.min(this.ecWindow.post, k));
        this.renderEc();
      }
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
    this.cal = new SessionCalendar(this.source.calendar(symbol));
    this.fmt = makeFormatters(this.opts.locale ?? 'ru-RU', this.cal.timezone);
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
        this.announce(this.legendText(target));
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
  private popoverKind: 'compare' | 'more' | 'help' | null = null;

  private togglePopover(kind: 'compare' | 'more' | 'help'): void {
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
    if (returnFocus) (was === 'compare' ? this.el.compareBtn : this.el.moreBtn).focus();
  }

  private renderPopover(): void {
    const p = this.el.popover;
    clear(p);
    if (this.popoverKind === 'compare') {
      const cands = (this.opts.compareCandidates ?? this.instruments.map((i) => i.symbol)).filter((s) => s !== this.symbol);
      const st = this.anchorState;
      p.append(
        h('div', { class: 'tide-pop-title' }, 'Сравнение от закреплённой базы'),
        h('p', { class: 'tide-pop-note' }, 'Ценовая доходность R = 100·(P / P', h('sub', {}, 'база'), ' − 1). Разница — в процентных пунктах. Не total return, не причинность.'),
        h('div', { class: 'tide-pop-label' }, 'Инструменты'),
        ...cands.map((s) =>
          h(
            'label',
            { class: 'tide-check' },
            h('input', { type: 'checkbox', 'data-cmp': s, checked: this.compareSymbols.includes(s) }),
            ` ${s}`,
            h('span', { class: 'tide-muted' }, ` ${this.instruments.find((i) => i.symbol === s)?.name ?? ''}`),
          ),
        ),
        h('div', { class: 'tide-pop-label' }, 'База'),
        h(
          'p',
          { class: 'tide-pop-note' },
          this.anchor
            ? st?.ok
              ? `close ${this.closeLabel(st.barT!)}${st.shifted ? ' (общая допустимая)' : ''}`
              : `не представима на ${INTERVAL_LABEL[this.interval]}: ${st?.detail ?? ''}`
            : 'не выбрана',
        ),
        h(
          'div',
          { class: 'tide-row' },
          h('button', { class: 'tide-btn', type: 'button', 'data-act': 'pick' }, this.anchor ? 'Изменить базу' : 'Выбрать на графике'),
          this.anchor ? h('button', { class: 'tide-btn', type: 'button', 'data-act': 'clear-anchor' }, 'Убрать базу') : null,
        ),
        h('div', { class: 'tide-pop-label' }, 'Шкала'),
        h(
          'div',
          { class: 'tide-seg', role: 'radiogroup', 'aria-label': 'Шкала' },
          h('button', { class: 'tide-seg-btn', type: 'button', role: 'radio', 'data-act': 'scale-percent', 'aria-checked': String(this.scale === 'percent'), disabled: !this.anchor }, '% от базы'),
          h('button', { class: 'tide-seg-btn', type: 'button', role: 'radio', 'data-act': 'scale-price', 'aria-checked': String(this.scale === 'price') }, 'Цены'),
        ),
      );
    } else if (this.popoverKind === 'more') {
      const theme = this.root.dataset.theme ?? 'auto';
      p.append(
        h('div', { class: 'tide-pop-label' }, 'Тема'),
        h(
          'div',
          { class: 'tide-seg', role: 'radiogroup', 'aria-label': 'Тема' },
          ...(['auto', 'light', 'dark'] as const).map((t) =>
            h('button', { class: 'tide-seg-btn', type: 'button', role: 'radio', 'data-theme-set': t, 'aria-checked': String(theme === t) }, t === 'auto' ? 'Авто' : t === 'light' ? 'Светлая' : 'Тёмная'),
          ),
        ),
        h('label', { class: 'tide-check' }, h('input', { type: 'checkbox', 'data-panel': 'volume', checked: this.panels.volume }), ' Объём'),
        h('label', { class: 'tide-check' }, h('input', { type: 'checkbox', 'data-panel': 'overview', checked: this.panels.overview }), ' Обзор истории'),
        h('div', { class: 'tide-row' }, h('button', { class: 'tide-btn', type: 'button', 'data-act': 'help' }, 'Клавиши…')),
      );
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
      ['← →', 'предыдущая / следующая свеча (закрепляет инспектор)'],
      ['Shift + ← →', 'сдвиг на 10 свечей'],
      ['+ / −', 'масштаб относительно выделенной точки'],
      ['A', 'закрепить базу сравнения на выделенной свече'],
      ['C', 'Compare'],
      ['E', 'показать / скрыть события'],
      ['[ / ]', 'предыдущее / следующее событие'],
      ['Enter', 'открыть событие на выделенной свече'],
      ['B', 'предыдущий вид'],
      ['Home / 0', 'к последним данным'],
      ['Esc', 'закрыть верхний слой / снять выделение'],
      ['Колесо / щипок', 'масштаб у курсора; горизонтальный свайп — сдвиг'],
      ['Двойной клик / тап', 'к последним данным'],
    ];
    clear(this.el.help);
    this.el.help.append(
      h('div', { class: 'tide-pop-title' }, 'Клавиши (когда график в фокусе)'),
      h('dl', { class: 'tide-keys' }, ...rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
      h('button', { class: 'tide-btn', type: 'button', 'data-close': '1' }, 'Закрыть'),
    );
  }

  private syncChrome(): void {
    const e = this.el;
    const sel = e.symbol as HTMLSelectElement;
    const list = this.instruments.length ? this.instruments : [{ symbol: this.symbol, name: this.symbol } as Instrument];
    if (sel.options.length !== list.length || [...sel.options].some((o, i) => o.value !== list[i].symbol)) {
      clear(sel);
      for (const i of list) sel.append(h('option', { value: i.symbol }, i.symbol));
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
    e.chartType.setAttribute('aria-label', this.chartType === 'candles' ? 'Тип: свечи (переключить на линию)' : 'Тип: линия (переключить на свечи)');
    e.compareBtn.classList.toggle('tide-on', this.compareSymbols.length > 0 || !!this.anchor);
    setText(e.compareBtn, this.compareSymbols.length ? `Compare · ${this.compareSymbols.length}` : 'Compare');
    e.eventsBtn.setAttribute('aria-pressed', String(this.eventsEnabled));
    e.eventsBtn.classList.toggle('tide-on', this.eventsEnabled);
    if (this.opts.features?.compare === false) e.compareBtn.hidden = true;
    if (this.opts.features?.events === false) e.eventsBtn.hidden = true;
    e.backBtn.toggleAttribute('disabled', this.viewHistory.length === 0);
    e.nav.hidden = !(this.panels.overview && this.opts.features?.overview !== false);
    this.renderQuote();
    this.renderStatus();
    this.renderContext();
    this.renderNotices();
    this.renderCard();
    this.renderEcPanel();
    this.renderLegend();
    if (this.popoverKind === 'compare') {
      // keep anchor text fresh without stealing focus
      const note = e.popover.querySelectorAll('.tide-pop-note')[1];
      if (note && this.anchorState?.ok) setText(note, `close ${this.closeLabel(this.anchorState.barT!)}${this.anchorState.shifted ? ' (общая допустимая)' : ''}`);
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
      const day = localDateKey(last.t, this.cal.timezone);
      for (let i = bars.length - 1; i >= 0; i--) {
        if (localDateKey(bars[i].t, this.cal.timezone) < day) {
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
        ? h('span', { class: 'tide-muted' }, ' —')
        : h(
            'span',
            { class: `tide-chg ${chg > 0 ? 'up' : chg < 0 ? 'down' : ''}`, title: 'Изменение к close предыдущей сессии' },
            ` ${dir} ${chg > 0 ? '+' : chg < 0 ? '−' : ''}${this.fmt.price(Math.abs(chg), d)} (${this.fmt.pct(pct)})`,
          ),
      last.provisional ? h('span', { class: 'tide-badge tide-forming', title: 'Свеча формируется из потока цен и ещё не сверена с историей' }, 'формируется') : null,
    );
  }

  private renderStatus(): void {
    const s = this.el.status;
    let text = '';
    let tone = 'ok';
    const t = this.lastUpdateAt ? this.fmt.time(this.asOf ?? this.lastUpdateAt) : null;
    if (!this.source) text = 'Данные хоста';
    else if (this.dataState === 'loading') text = 'Загрузка…';
    else if (this.dataState === 'error') {
      text = 'Ошибка загрузки';
      tone = 'error';
    } else if (this.transport === 'offline') {
      text = `Нет соединения${t ? ` · данные до ${t}` : ''}`;
      tone = 'warn';
    } else if (this.transport === 'retrying') {
      text = 'Переподключение…';
      tone = 'warn';
    } else if (this.dataState === 'reconciling') text = 'Сверка истории…';
    else if (this.dataState === 'partial') {
      text = 'Сверка не завершена';
      tone = 'warn';
    } else if (this.market === 'closed') text = 'Сессия закрыта';
    else if (this.transport === 'open') text = `Поток${t ? ` · ${t}` : ''}`;
    else text = 'История';
    clear(s);
    s.append(h('span', { class: `tide-state tide-${tone}` }, h('span', { class: 'tide-dot', 'aria-hidden': 'true' }), text));
    s.dataset.tone = tone;
  }

  private renderContext(): void {
    const inst = this.instruments.find((i) => i.symbol === this.symbol);
    const caps = this.source?.capabilities();
    const parts = [
      inst ? `${inst.exchange}` : null,
      this.cal.spec.open === '00:00' && this.cal.spec.close === '24:00' && !this.cal.spec.weekend.length ? '24/7' : 'RTH',
      INTERVAL_LABEL[this.interval],
      this.cal.timezone,
      inst?.currency ?? null,
      caps ? caps.label : 'данные хоста',
    ].filter(Boolean);
    const c = this.el.context;
    clear(c);
    c.append(h('span', {}, parts.join(' · ')));
    if (caps?.note) c.append(h('span', { class: 'tide-muted' }, ` · ${caps.note}`));
    if (this.reconciledUntil && this.source && isIntraday(this.interval)) c.append(h('span', { class: 'tide-muted' }, ` · сверено до ${this.fmt.barTime(this.reconciledUntil, this.interval)}`));
    if (this.anchor && this.anchorState?.ok) {
      c.append(h('span', { class: 'tide-anchor-chip' }, `База: close ${this.closeLabel(this.anchorState.barT!)}`));
    }
  }

  private notify(n: Notice): void {
    const i = this.notices.findIndex((x) => x.id === n.id);
    if (i >= 0) this.notices[i] = n;
    else this.notices.push(n);
    if (this.notices.length > 4) this.notices.shift();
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
          h('button', { class: 'tide-x', type: 'button', 'data-notice': n.id, 'data-action': -1, 'aria-label': 'Скрыть' }, '×'),
        ),
      );
    }
  }

  private legendText(i: number): string {
    const b = this.primary.bars[i];
    if (!b) return '';
    const d = this.priceDecimals();
    return `${this.symbol} ${this.fmt.barTime(b.t, this.interval)}: open ${this.fmt.price(b.o, d)}, high ${this.fmt.price(b.h, d)}, low ${this.fmt.price(b.l, d)}, close ${this.fmt.price(b.c, d)}, объём ${this.fmt.volume(b.v)}${b.provisional ? ', формируется' : ''}`;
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
        b.provisional ? h('span', { class: 'tide-badge tide-forming' }, 'формируется') : null,
        this.crosshair?.pinned ? h('span', { class: 'tide-badge' }, 'закреплено') : null,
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
          h('span', { class: 'tide-num' }, Number.isFinite(vals[k]) ? this.fmt.pct(vals[k]) : 'нет данных'),
          h('span', { class: 'tide-num tide-muted' }, raw !== null ? this.fmt.price(raw, d) : '—'),
        );
      });
      lg.append(...rows);
      if (lines.length >= 2) {
        const sp = spreadPP(vals[0], vals[1]);
        lg.append(h('div', { class: 'tide-lg-row tide-spread' }, `${lines[0].label} − ${lines[1].label}: `, h('span', { class: 'tide-num' }, this.fmt.pp(sp))));
      }
      const st = this.anchorState!;
      lg.append(h('div', { class: 'tide-lg-row tide-muted' }, `от close ${this.closeLabel(st.barT!)} · ценовая доходность`));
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
          h('span', {}, h('span', { class: 'tide-muted' }, 'V '), h('span', { class: 'tide-num' }, this.fmt.volume(b.v))),
        ),
      );
      if (this.compareSymbols.length && this.anchor && !this.anchorState?.ok) {
        lg.append(h('div', { class: 'tide-lg-row tide-warn-text' }, 'Сравнение приостановлено — см. сообщение о базе'));
      } else if (this.compareSymbols.length && this.scale === 'price') {
        for (const s of this.compareSymbols) {
          const v = valueAt(this.compare.get(s)?.bars ?? [], b.t);
          lg.append(h('div', { class: 'tide-lg-row' }, h('span', {}, s), h('span', { class: 'tide-num' }, v !== null ? this.fmt.price(v, d) : 'нет данных')));
        }
      }
    }
    const gap = this.gaps.find((g) => indexAtOrBefore(bars, g.from) === i - 1);
    if (gap) lg.append(h('div', { class: 'tide-lg-row tide-warn-text' }, `Перед этой свечой нет данных: ${gap.count} бар(ов) по календарю`));
  }

  // ---- event card
  private onCardClick(ev: Event): void {
    const act = (ev.target as HTMLElement).closest('[data-act]') as HTMLElement | null;
    if (!act || !this.openEventId) return;
    if (act.dataset.act === 'close') {
      this.openEvent(null);
      this.el.stage.focus();
    } else if (act.dataset.act === 'compare') this.compareWithPrevious(this.openEventId);
  }

  private renderCard(): void {
    const card = this.el.card;
    const ev = this.events.find((e) => e.id === this.openEventId);
    if (!ev || !this.eventsEnabled || this.ecOpen) {
      if (!card.hidden) card.hidden = true;
      card.dataset.sig = '';
      return;
    }
    const daily = this.eventDaily?.bars ?? [];
    const sig = `${ev.id}|${daily.length}|${this.width}|${this.ts.rightIndex.toFixed(2)}|${this.ts.barSpacing.toFixed(2)}`;
    const idx = this.eventIndex(ev);
    const x = idx >= 0 ? this.ts.indexToX(idx) : this.layout.plotW / 2;
    const cardW = Math.min(300, this.layout.plotW - 16);
    card.style.left = `${Math.max(8, Math.min(this.layout.plotW - cardW - 8, x - cardW / 2))}px`;
    card.style.width = `${cardW}px`;
    if (card.dataset.sig?.startsWith(`${ev.id}|${daily.length}|`) && !card.hidden) {
      card.dataset.sig = sig;
      return;
    }
    card.dataset.sig = sig;
    card.hidden = false;
    clear(card);
    const a = alignEvent(ev, this.cal);
    const sum = reactionSummary(ev, daily, this.cal);
    const timing = { bmo: 'до открытия (BMO)', amc: 'после закрытия (AMC)', dmh: 'во время сессии', unknown: 'неизвестно' }[ev.timing];
    const rows: [string, Node | string][] = [
      ['Дата публикации', this.fmt.date(dateKey(ev.date))],
      ['Время', `${timing} · время суток не указано`],
    ];
    if (a.ok) {
      rows.push(['Сессия −1 (база)', `close ${this.fmt.date(a.base)}`]);
      rows.push(['Сессия 0 (реакция)', this.fmt.date(a.react)]);
      if (sum?.day0 !== null && sum?.day0 !== undefined) {
        rows.push([
          'Изменение, сессия 0',
          h('span', {}, h('strong', { class: 'tide-num' }, this.fmt.pct(sum.day0)), h('span', { class: 'tide-muted' }, ` (гэп на открытии ${this.fmt.pct(sum.gap!)})`)),
        ]);
      } else rows.push(['Изменение', daily.length ? 'нет данных за базовую/реагирующую сессию' : 'загрузка…']);
    } else rows.push(['Выравнивание', a.detail]);
    this.sparkCanvas = h('canvas', { class: 'tide-spark', 'aria-hidden': 'true' });
    add(card,
      h(
        'div',
        { class: 'tide-card-head' },
        h('strong', {}, `Earnings · ${ev.label ?? ev.date}`),
        h('button', { class: 'tide-x', type: 'button', 'data-act': 'close', 'aria-label': 'Закрыть' }, '×'),
      ),
      h('dl', { class: 'tide-card-dl' }, ...rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
      a.ok ? h('div', { class: 'tide-spark-wrap' }, this.sparkCanvas, h('span', { class: 'tide-muted tide-small-text' }, 'сессии −1…+3, close к close сессии −1')) : null,
      a.ok && a.note ? h('p', { class: 'tide-muted tide-small-text' }, a.note) : null,
      h('p', { class: 'tide-muted tide-small-text' }, `Источник: ${ev.source}. Связь во времени, не причинность.`),
      a.ok ? h('button', { class: 'tide-btn tide-primary', type: 'button', 'data-act': 'compare' }, 'Compare with previous events') : null,
    );
    if (a.ok && daily.length) {
      const tr = eventTrajectory(ev, daily, this.cal, { pre: -1, post: 3 });
      if (tr.ok) drawSparkline(this.sparkCanvas, 140, 36, this.dpr, this.theme, tr.points);
    }
  }

  // ---- event compare panel
  private onEcClick(ev: Event): void {
    const t = (ev.target as HTMLElement).closest('[data-act]') as HTMLElement | null;
    if (!t) return;
    const id = t.dataset.id ?? '';
    switch (t.dataset.act) {
      case 'close':
        this.ecOpen = false;
        this.emitEc();
        this.commit();
        this.invalidate();
        this.el.eventsBtn.focus();
        break;
      case 'remove':
        this.ecIds = this.ecIds.filter((x) => x !== id);
        if (!this.ecIds.length) this.ecOpen = false;
        this.emitEc();
        this.commit();
        this.invalidate();
        break;
      case 'jump':
        this.jumpToEvent(id);
        break;
    }
  }

  private onEcChange(ev: Event): void {
    const t = ev.target as HTMLSelectElement;
    if (t.dataset.act === 'add' && t.value) {
      this.ecIds = [...this.ecIds, t.value].slice(0, 4);
      this.emitEc();
    } else if (t.dataset.act === 'pre') this.ecWindow = { ...this.ecWindow, pre: Number(t.value) };
    else if (t.dataset.act === 'post') this.ecWindow = { ...this.ecWindow, post: Number(t.value) };
    else return;
    this.emitEc();
    this.commit();
    this.el.ec.dataset.sig = '';
    this.invalidate();
  }

  private ecSeries(): { series: EventSeries[]; rows: { ev: MarketEvent; tr: Trajectory; style: { color: string; dash: number[]; marker: SeriesLine['marker'] } }[] } {
    const colors = [this.theme.accent, this.theme.series2, this.theme.series3, this.theme.event];
    const rows = this.trajectories().map((x, k) => ({ ...x, style: { color: colors[k % colors.length], ...SERIES_STYLE[k % SERIES_STYLE.length] } }));
    const series: EventSeries[] = rows
      .filter((r) => r.tr.ok)
      .map((r) => ({ id: r.ev.id, label: r.ev.label ?? r.ev.date, points: r.tr.ok ? r.tr.points : [], ...r.style }));
    return { series, rows };
  }

  private renderEcPanel(): void {
    const ec = this.el.ec;
    const show = this.ecOpen && this.eventsEnabled;
    ec.hidden = !show;
    this.el.stage.classList.toggle('tide-hidden', show);
    if (!show) return;
    const focus = this.events.find((e) => e.id === this.ecIds[0]);
    const daily = this.eventDaily?.bars.length ?? 0;
    const sig = JSON.stringify([this.ecIds, this.ecWindow, daily, this.ecHoverK, this.events.length]);
    if (ec.dataset.sig === sig) return;
    ec.dataset.sig = sig;
    const { rows } = this.ecSeries();
    const candidates = focus ? previousEvents(this.events, focus).filter((e) => !this.ecIds.includes(e.id)) : [];
    const k = this.ecHoverK ?? 0;
    const pre = Math.min(-1, this.ecWindow.pre);
    const okRows = rows.filter((r) => r.tr.ok);
    const atK = okRows.map((r) => (r.tr.ok ? r.tr.points.find((p) => p.k === k)?.pct ?? null : null)).filter((v): v is number => v !== null);
    clear(ec);
    ec.append(
      h(
        'div',
        { class: 'tide-ec-head' },
        h('strong', {}, `Исторические реакции на earnings · ${this.symbol}`),
        h('button', { class: 'tide-btn tide-small', type: 'button', 'data-act': 'close' }, '← К графику'),
      ),
      h(
        'div',
        { class: 'tide-ec-controls' },
        h('label', {}, 'Окно: от ', sel('pre', [-10, -5, -3, -2, -1], pre), ' до ', sel('post', [1, 3, 5, 10, 15, 20], this.ecWindow.post), ' сессий'),
        candidates.length && this.ecIds.length < 4
          ? h(
              'label',
              {},
              'Добавить: ',
              h(
                'select',
                { class: 'tide-select', 'data-act': 'add' },
                h('option', { value: '' }, 'предыдущее событие…'),
                ...candidates.map((e) => {
                  const ok = alignEvent(e, this.cal).ok;
                  return h('option', { value: e.id, disabled: !ok }, `${this.eventName(e)}${ok ? '' : ' — время неизвестно, исключено'}`);
                }),
              ),
            )
          : null,
      ),
      h(
        'ul',
        { class: 'tide-chips' },
        ...rows.map((r) =>
          h(
            'li',
            { class: 'tide-chip' },
            h('span', { class: 'tide-swatch', 'data-shape': r.style.marker, 'data-dash': r.style.dash.length ? '1' : '0', style: `--c:${r.style.color}`, 'aria-hidden': 'true' }),
            h('span', {}, `${this.eventName(r.ev)} · ${r.ev.timing.toUpperCase()}`),
            r.tr.ok
              ? h('span', { class: 'tide-muted' }, ` · −1: ${this.fmt.dateShort(r.tr.baseDay)}, 0: ${this.fmt.dateShort(r.tr.reactDay)}`)
              : h('span', { class: 'tide-warn-text' }, ` · ${this.eventDaily ? r.tr.detail : 'дневные цены ещё не загружены'}`),
            r.tr.ok && r.tr.missing ? h('span', { class: 'tide-warn-text' }, ` · пропусков: ${r.tr.missing}`) : null,
            r.tr.ok && r.tr.incomplete ? h('span', { class: 'tide-muted' }, ' · окно ещё не завершено') : null,
            h('button', { class: 'tide-link', type: 'button', 'data-act': 'jump', 'data-id': r.ev.id }, 'на графике'),
            r.ev.id !== this.ecIds[0] ? h('button', { class: 'tide-x', type: 'button', 'data-act': 'remove', 'data-id': r.ev.id, 'aria-label': `Убрать ${r.ev.date}` }, '×') : null,
          ),
        ),
      ),
      this.el.ecCanvasWrap,
      h(
        'table',
        { class: 'tide-ec-table' },
        h('caption', { class: 'tide-sr-cap' }, 'Изменение close относительно close сессии −1, %'),
        h(
          'thead',
          {},
          h(
            'tr',
            {},
            h('th', { scope: 'col' }, 'Событие'),
            ...range(pre, this.ecWindow.post).map((kk) => h('th', { scope: 'col', class: kk === k ? 'tide-hl' : '' }, kk > 0 ? `+${kk}` : `${kk}`)),
          ),
        ),
        h(
          'tbody',
          {},
          ...okRows.map((r) =>
            h(
              'tr',
              {},
              h('th', { scope: 'row' }, r.ev.date),
              ...(r.tr.ok ? r.tr.points : []).map((p) =>
                h(
                  'td',
                  { class: `tide-num ${p.k === k ? 'tide-hl' : ''}`, title: `${this.fmt.date(p.day)}${p.close !== null ? ` · close ${this.fmt.price(p.close, 2)}` : ''}` },
                  p.pct !== null ? this.fmt.pct(p.pct) : p.future ? '…' : 'н/д',
                ),
              ),
            ),
          ),
        ),
      ),
      h(
        'p',
        { class: 'tide-muted tide-small-text' },
        `N = ${okRows.length}${okRows.length < 5 ? ' — очень малая выборка, не основание для выводов' : ''}. `,
        atK.length ? `Сессия ${k > 0 ? '+' : ''}${k}: диапазон ${this.fmt.pct(Math.min(...atK))} … ${this.fmt.pct(Math.max(...atK))}. ` : '',
        'Ось X — торговые сессии относительно реакции, не календарное время. Описание прошлых реакций, не прогноз и не причинность.',
      ),
    );
    this.renderEc();
    function sel(act: string, values: number[], cur: number): HTMLSelectElement {
      const s = h('select', { class: 'tide-select', 'data-act': act, 'aria-label': act === 'pre' ? 'Начало окна' : 'Конец окна' });
      for (const v of values) s.append(h('option', { value: v, selected: v === cur }, v > 0 ? `+${v}` : `${v}`));
      return s;
    }
  }

  private renderEc(): void {
    if (!this.ecOpen || this.el.ec.hidden) return;
    const wrap = this.el.ecCanvasWrap;
    const w = wrap.clientWidth;
    const hgt = Math.max(160, Math.min(320, Math.round(w * 0.45)));
    if (w <= 0) return;
    const { series } = this.ecSeries();
    drawEventChart(this.ecCanvas, w, hgt, this.dpr, this.theme, this.fmt, series, Math.min(-1, this.ecWindow.pre), this.ecWindow.post, this.ecHoverK);
    // refresh highlighted column without rebuilding while hovering
    const sig = this.el.ec.dataset.sig ?? '';
    const parsed = sig ? (JSON.parse(sig) as unknown[]) : [];
    if (parsed[3] !== this.ecHoverK) {
      this.el.ec.dataset.sig = '';
      this.dirtyUi = true;
      this.schedule();
    }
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

function range(a: number, b: number): number[] {
  const out: number[] = [];
  for (let k = a; k <= b; k++) out.push(k);
  return out;
}

/** Convert a time-domain range between intervals (keys differ: instants vs date keys). */
export function convertRange(vp: Extract<ViewportSnapshot, { mode: 'range' }>, from: Interval, to: Interval, cal: SessionCalendar): ViewportSnapshot {
  const toDay = (t: number) => (isIntraday(from) ? localDateKey(t, cal.timezone) : t);
  if (isIntraday(to)) {
    const a = isIntraday(from) ? vp.from : cal.sessionOpen(cal.isTradingDay(vp.from) ? vp.from : cal.nextTradingDay(vp.from));
    const lastDay = from === '1week' ? vp.to + 4 * 86400000 : toDay(vp.to);
    const b = isIntraday(from) ? vp.to : cal.sessionClose(cal.isTradingDay(lastDay) ? lastDay : cal.prevTradingDay(lastDay)) - 1;
    return { mode: 'range', from: a, to: b };
  }
  return { mode: 'range', from: toDay(vp.from), to: toDay(vp.to) };
}

export { isoDate };
