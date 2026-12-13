/**
 * Local Fixture Mode data source: deterministic synthetic history ("REST") and a replayed
 * price stream ("WebSocket") with controllable faults. Everything is labelled Demo Data.
 *
 * Replay: the last demo session (DEMO_END) is replayed from 13:00 exchange time, one
 * 10-second price observation per symbol per tick (default 1 tick/s ≈ 1 event/s/symbol).
 */
import type { Bar, Instrument, Interval, MarketEvent, TransportState } from '../core/types';
import { INTERVALS } from '../core/types';
import { aggregate, INTRADAY_STEP, isIntraday } from '../core/timeframes';
import { dateKey, HOUR, MINUTE } from '../core/time';
import type { CalendarSpec } from '../core/calendar';
import {
  abortableDelay,
  DataError,
  type DataSource,
  type HistoryRequest,
  type HistoryResponse,
  type SourceCapabilities,
  type StreamMessage,
} from './source';
import {
  DEMO_CALENDAR,
  DEMO_END,
  DEMO_EVENTS,
  SYMBOLS,
  TICK_MS,
  dailyPath,
  demoCalendar,
  intradayDays,
  minuteBars,
  tickPath,
} from './fixtures/generator';

export interface ClockStore {
  load(): number | null;
  save(tick: number): void;
}

export interface FixtureOptions {
  /** Real-time ticks per second (1 = ~1 observation per second per symbol). */
  speed?: number;
  /** History latency in ms; per-symbol variation is added deterministically. */
  latencyMs?: number;
  clock?: ClockStore;
  /** Replay start, exchange-local 'HH:MM' on DEMO_END. */
  replayFrom?: string;
}

type Listener = (msg: StreamMessage) => void;

export interface FixtureState {
  tick: number;
  totalTicks: number;
  now: number;
  paused: boolean;
  speed: number;
  transport: TransportState;
  networkDown: boolean;
  marketClosed: boolean;
  subscriptions: number;
  latencyMs: number;
  pending: { duplicate: number; outOfOrder: number; drop: number; failHistory: number };
  delivered: number;
}

const SYMBOL_LATENCY_FACTOR: Record<string, number> = { 'DEMO-A': 1, 'DEMO-B': 2.4, 'DEMO-IDX': 0.6 };

export class FixtureSource implements DataSource {
  private readonly lastDay = dateKey(DEMO_END);
  private readonly replayStart: number;
  private readonly sessionClose: number;
  private tick = 0;
  private speed: number;
  private latencyMs: number;
  private paused = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempt = 0;
  private transport: TransportState = 'idle';
  private networkDown = false;
  private marketClosedSent = false;
  private readonly subs = new Map<string, Set<Listener>>();
  private readonly clock?: ClockStore;
  private delivered = 0;
  // fault injection
  private dupNext = 0;
  private oooNext = 0;
  private dropNext = 0;
  private failHistory = 0;
  private held: { ticksLeft: number; msgs: { symbol: string; msg: StreamMessage }[] }[] = [];
  private completedCache = new Map<string, Bar[]>();
  private listenersChanged: (() => void) | null = null;

  constructor(opts: FixtureOptions = {}) {
    const [h, m] = (opts.replayFrom ?? '13:00').split(':').map(Number);
    this.replayStart = demoCalendar.sessionOpen(this.lastDay) + (h - 9) * HOUR + (m - 30) * MINUTE;
    this.sessionClose = demoCalendar.sessionClose(this.lastDay);
    this.speed = opts.speed ?? 1;
    this.latencyMs = opts.latencyMs ?? 220;
    this.clock = opts.clock;
    const saved = this.clock?.load();
    if (saved !== null && saved !== undefined && saved >= 0) this.tick = Math.min(saved, this.totalTicks);
  }

  // ---------------------------------------------------------------- DataSource
  capabilities(): SourceCapabilities {
    return {
      id: 'fixture',
      label: 'Demo Data',
      synthetic: true,
      intervals: [...INTERVALS],
      live: true,
      events: true,
      attribution: 'Синтетические демо-данные Tide. Не рыночные котировки.',
      note: `Повтор синтетической сессии ${DEMO_END}`,
    };
  }

  async instruments(): Promise<Instrument[]> {
    return Object.values(SYMBOLS).map((s) => s.inst);
  }

  calendar(_symbol: string): CalendarSpec {
    return DEMO_CALENDAR;
  }

  now(): number {
    return this.replayStart + this.tick * TICK_MS;
  }

  activeSubscriptions(): number {
    let n = 0;
    for (const s of this.subs.values()) n += s.size;
    return n;
  }

  async loadHistory(req: HistoryRequest, signal: AbortSignal): Promise<HistoryResponse> {
    const spec = SYMBOLS[req.symbol];
    const latency = Math.round(this.latencyMs * (SYMBOL_LATENCY_FACTOR[req.symbol] ?? 1));
    await abortableDelay(latency, signal);
    if (this.failHistory > 0) {
      this.failHistory--;
      throw new DataError('network', 'Симуляция: сбой сети при запросе истории');
    }
    if (this.networkDown) throw new DataError('network', 'Симуляция: нет соединения');
    if (!spec) throw new DataError('not_found', `Инструмент ${req.symbol} не найден`);
    const all = this.seriesUpToNow(req.symbol, req.interval);
    let bars: Bar[];
    let earliestReached: boolean;
    if (req.range) {
      bars = all.filter((b) => b.t >= req.range!.from && b.t <= req.range!.to);
      earliestReached = all.length === 0 || all[0].t >= req.range.from;
    } else {
      const end = req.endBefore ?? Infinity;
      let hi = all.length;
      while (hi > 0 && all[hi - 1].t >= end) hi--;
      const lo = Math.max(0, hi - req.limit);
      bars = all.slice(lo, hi);
      earliestReached = lo === 0;
    }
    return { bars: bars.map((b) => ({ ...b })), earliestReached, fetchedAt: Date.now(), asOf: this.now(), provenance: 'synthetic' };
  }

  async loadEvents(symbol: string, signal: AbortSignal): Promise<MarketEvent[]> {
    await abortableDelay(Math.round(this.latencyMs * 0.5), signal);
    if (this.networkDown) throw new DataError('network', 'Симуляция: нет соединения');
    return DEMO_EVENTS.filter((e) => e.symbol === symbol).map((e) => ({ ...e }));
  }

  subscribe(symbol: string, listener: Listener): () => void {
    let set = this.subs.get(symbol);
    if (!set) this.subs.set(symbol, (set = new Set()));
    set.add(listener);
    if (this.transport === 'idle' || this.transport === 'closed') this.setTransport(this.networkDown ? 'retrying' : 'open');
    const transport = this.transport;
    queueMicrotask(() => {
      if (!set!.has(listener)) return;
      listener({ type: 'transport', state: transport });
      listener({ type: 'subscription', symbol, ok: Boolean(SYMBOLS[symbol]), detail: SYMBOLS[symbol] ? undefined : 'unknown symbol' });
      if (this.isClosed()) listener({ type: 'market', state: 'closed', detail: 'Демо-сессия завершена (16:00 по календарю демо-биржи)' });
      else listener({ type: 'market', state: 'open' });
    });
    this.ensureTimer();
    this.listenersChanged?.();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      set!.delete(listener);
      if (set!.size === 0) this.subs.delete(symbol);
      if (this.activeSubscriptions() === 0) this.stopAll();
      this.listenersChanged?.();
    };
  }

  // ---------------------------------------------------------------- controls (dev panel)
  get totalTicks(): number {
    return Math.max(0, Math.floor((this.sessionClose - this.replayStart) / TICK_MS) - 1);
  }

  state(): FixtureState {
    return {
      tick: this.tick,
      totalTicks: this.totalTicks,
      now: this.now(),
      paused: this.paused,
      speed: this.speed,
      transport: this.transport,
      networkDown: this.networkDown,
      marketClosed: this.isClosed(),
      subscriptions: this.activeSubscriptions(),
      latencyMs: this.latencyMs,
      pending: { duplicate: this.dupNext, outOfOrder: this.oooNext, drop: this.dropNext, failHistory: this.failHistory },
      delivered: this.delivered,
    };
  }

  onChange(cb: (() => void) | null): void {
    this.listenersChanged = cb;
  }

  pause(): void {
    this.paused = true;
    this.stopTimer();
    this.listenersChanged?.();
  }
  resume(): void {
    this.paused = false;
    this.ensureTimer();
    this.listenersChanged?.();
  }
  setSpeed(ticksPerSecond: number): void {
    this.speed = Math.max(0.25, Math.min(30, ticksPerSecond));
    this.stopTimer();
    this.ensureTimer();
    this.listenersChanged?.();
  }
  setLatency(ms: number): void {
    this.latencyMs = Math.max(0, Math.min(5000, ms));
  }
  duplicateNext(n = 1): void {
    this.dupNext += n;
  }
  outOfOrderNext(): void {
    this.oooNext += 1;
  }
  /** Silently drop the next n ticks while the connection stays open (stream gap). */
  dropNextTicks(n = 30): void {
    this.dropNext += n;
  }
  failNextHistory(n = 1): void {
    this.failHistory += n;
  }
  /** Simulate a network outage: the stream stops, retries fail until reconnect(). */
  disconnect(): void {
    if (this.networkDown) return;
    this.networkDown = true;
    this.retryAttempt = 0;
    this.broadcast({ type: 'transport', state: 'offline', detail: 'Симуляция разрыва соединения' });
    this.transport = 'offline';
    this.scheduleRetry();
    this.listenersChanged?.();
  }
  /** Restore the network; the next retry succeeds immediately. */
  reconnect(): void {
    this.networkDown = false;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.transport !== 'open' && this.activeSubscriptions() > 0) this.attemptReconnect();
    this.listenersChanged?.();
  }
  restartReplay(): void {
    this.tick = 0;
    this.marketClosedSent = false;
    this.clock?.save(0);
    this.completedCache.clear();
  }

  /** Stop timers (host-owned dispose). Listeners must already be gone. */
  dispose(): void {
    this.stopAll();
    this.subs.clear();
  }

  // ---------------------------------------------------------------- internals
  private isClosed(): boolean {
    return this.tick >= this.totalTicks;
  }

  private setTransport(s: TransportState, extra: Partial<Extract<StreamMessage, { type: 'transport' }>> = {}): void {
    this.transport = s;
    this.broadcast({ type: 'transport', state: s, ...extra });
  }

  private broadcast(msg: StreamMessage): void {
    for (const set of this.subs.values()) for (const l of [...set]) l(msg);
  }

  private ensureTimer(): void {
    if (this.timer || this.paused || this.activeSubscriptions() === 0 || this.isClosed()) return;
    this.timer = setInterval(() => this.step(), Math.round(1000 / this.speed));
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private stopAll(): void {
    this.stopTimer();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.transport !== 'offline' || !this.networkDown) this.transport = 'closed';
  }

  private scheduleRetry(): void {
    if (this.retryTimer || this.activeSubscriptions() === 0) return;
    this.retryAttempt++;
    const base = Math.min(8000, 1000 * Math.pow(2, this.retryAttempt - 1));
    const jitter = (this.retryAttempt * 137) % 300; // deterministic jitter
    const delay = base + jitter;
    this.transport = 'retrying';
    this.broadcast({ type: 'transport', state: 'retrying', attempt: this.retryAttempt, retryInMs: delay });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.attemptReconnect();
    }, delay);
  }

  private attemptReconnect(): void {
    if (this.networkDown) {
      this.scheduleRetry();
      return;
    }
    this.retryAttempt = 0;
    this.setTransport('open');
    for (const [symbol, set] of this.subs) for (const l of set) l({ type: 'subscription', symbol, ok: true });
    this.ensureTimer();
  }

  private step(): void {
    if (this.isClosed()) {
      this.stopTimer();
      if (!this.marketClosedSent) {
        this.marketClosedSent = true;
        this.broadcast({ type: 'market', state: 'closed', detail: 'Демо-сессия завершена (16:00 по календарю демо-биржи)' });
      }
      return;
    }
    this.tick++;
    if (this.tick % 5 === 0) this.clock?.save(this.tick);
    // release held (out-of-order) observations
    for (const h of this.held) h.ticksLeft--;
    const ready = this.held.filter((h) => h.ticksLeft <= 0);
    this.held = this.held.filter((h) => h.ticksLeft > 0);
    if (this.networkDown || this.transport !== 'open') return; // ticks lost while offline
    if (this.dropNext > 0) {
      this.dropNext--;
      return;
    }
    const now = this.now();
    const open = demoCalendar.sessionOpen(this.lastDay);
    const idx = Math.floor((now - open) / TICK_MS);
    const out: { symbol: string; msg: StreamMessage }[] = [];
    for (const symbol of this.subs.keys()) {
      if (!SYMBOLS[symbol]) continue;
      const path = tickPath(symbol, this.lastDay);
      if (idx < 0 || idx >= path.length) continue;
      out.push({ symbol, msg: { type: 'price', obs: { symbol, price: path[idx], time: open + idx * TICK_MS, dayVolume: null } } });
    }
    let deliver = out;
    if (this.oooNext > 0) {
      this.oooNext--;
      this.held.push({ ticksLeft: 2, msgs: out });
      deliver = [];
    }
    if (this.dupNext > 0) {
      this.dupNext--;
      deliver = [...deliver, ...deliver];
    }
    for (const h of ready) deliver = [...deliver, ...h.msgs];
    for (const d of deliver) {
      const set = this.subs.get(d.symbol);
      if (!set) continue;
      for (const l of [...set]) l(d.msg);
      this.delivered++;
    }
  }

  /** All bars of a series visible at the current replay clock. */
  private seriesUpToNow(symbol: string, interval: Interval): Bar[] {
    const completed = this.completedBars(symbol, interval);
    const today = this.todayBars(symbol, interval);
    if (interval === '1week') {
      // recompute the last week with today's partial daily bar
      const daily = [...this.completedBars(symbol, '1day'), ...this.todayBars(symbol, '1day')];
      return aggregate(daily, '1day', '1week', demoCalendar).map((b, i, arr) => (i === arr.length - 1 ? { ...b, provisional: true } : b));
    }
    return [...completed, ...today];
  }

  /** Bars for all sessions before the replay day (cached). */
  private completedBars(symbol: string, interval: Interval): Bar[] {
    const key = `${symbol}|${interval}`;
    const hit = this.completedCache.get(key);
    if (hit) return hit;
    const spec = SYMBOLS[symbol];
    const missing = new Set(spec.missingDays.map(dateKey));
    const iDays = intradayDays().filter((d) => d < this.lastDay);
    const iSet = new Set(iDays);
    let bars: Bar[] = [];
    if (interval === '1day' || interval === '1week') {
      for (const p of dailyPath(symbol)) {
        if (p.day >= this.lastDay || missing.has(p.day)) continue;
        if (iSet.has(p.day)) bars.push(...aggregate(minuteBars(symbol, p.day), '1min', '1day', demoCalendar));
        else bars.push({ t: p.day, o: p.o, h: p.h, l: p.l, c: p.c, v: p.v });
      }
      if (interval === '1week') bars = aggregate(bars, '1day', '1week', demoCalendar);
    } else {
      for (const d of iDays) {
        if (missing.has(d)) continue;
        bars.push(...this.applyOutage(symbol, interval, aggregate(minuteBars(symbol, d), '1min', interval, demoCalendar)));
      }
    }
    this.completedCache.set(key, bars);
    return bars;
  }

  /** Replay-day bars up to the replay clock; the bucket containing `now` is provisional. */
  private todayBars(symbol: string, interval: Interval): Bar[] {
    if (interval === '1week') return [];
    const now = this.now();
    const open = demoCalendar.sessionOpen(this.lastDay);
    const pts = tickPath(symbol, this.lastDay);
    const daily = dailyPath(symbol).find((p) => p.day === this.lastDay)!;
    const lastIdx = Math.min(pts.length - 1, Math.floor((now - open) / TICK_MS));
    if (lastIdx < 0) return [];
    const full = minuteBars(symbol, this.lastDay);
    const perMin = MINUTE / TICK_MS;
    const minutes: Bar[] = [];
    for (let k = 0; k * perMin <= lastIdx; k++) {
      const s = k * perMin;
      const e = Math.min(lastIdx + 1, s + perMin);
      let h = -Infinity;
      let l = Infinity;
      for (let i = s; i < e; i++) {
        h = Math.max(h, pts[i]);
        l = Math.min(l, pts[i]);
      }
      const complete = e === s + perMin || e === pts.length;
      minutes.push({ t: open + k * MINUTE, o: pts[s], h, l, c: pts[e - 1], v: complete ? full[k].v : null, provisional: !complete || undefined });
    }
    void daily;
    let bars = aggregate(minutes, '1min', interval, demoCalendar);
    bars = this.applyOutage(symbol, interval, bars);
    // the bucket containing `now` is still forming
    if (bars.length && !this.isClosed()) {
      const last = bars[bars.length - 1];
      bars[bars.length - 1] = { ...last, provisional: true, v: isIntraday(interval) ? last.v : null };
    }
    return bars;
  }

  private applyOutage(symbol: string, interval: Interval, bars: Bar[]): Bar[] {
    const o = SYMBOLS[symbol].outage;
    if (!o || !isIntraday(interval)) return bars;
    const day = dateKey(o[0]);
    const [fh, fm] = o[1].split(':').map(Number);
    const [th, tm] = o[2].split(':').map(Number);
    const open = demoCalendar.sessionOpen(day);
    const from = open + (fh - 9) * HOUR + (fm - 30) * MINUTE;
    const to = open + (th - 9) * HOUR + (tm - 30) * MINUTE;
    const step = INTRADAY_STEP[interval];
    return bars.filter((b) => !(b.t < to && b.t + step > from));
  }
}
