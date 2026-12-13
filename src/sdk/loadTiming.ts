/**
 * Time-to-first-show instrumentation (ADR-0012 §1).
 *
 *  - TTFS: from createTide() (or a series/timeframe switch) to the first frame that draws real
 *    candles of the current generation, whatever their origin (cache, network, host).
 *  - TTFF: to the first frame whose candles were confirmed by the data source in this generation.
 *
 * The chart reports facts (a load started, bars arrived, a frame was drawn); this module turns them
 * into durations and User Timing marks (`tide:create`, `tide:first-show`, `tide:first-fresh`).
 */
import type { Interval } from '../core/shared';
import type { LoadTiming, LoadOrigin } from './types';

type Clock = () => number;

interface Run {
  gen: number;
  symbol: string;
  interval: Interval;
  startedAt: number;
  initial: boolean;
  /** Origin of bars merged in this generation but not drawn yet. */
  pendingShow: LoadOrigin | null;
  pendingFresh: boolean;
  showMs: number | null;
  showFrom: LoadOrigin | null;
  freshMs: number | null;
}

function mark(name: string, detail: Record<string, unknown>): void {
  try {
    performance.mark(name, { detail });
  } catch {
    /* User Timing unavailable: durations are still reported in diagnostics */
  }
}

export class LoadTimer {
  private readonly createdAt: number;
  private run: Run | null = null;
  private first: { showMs: number | null; showFrom: LoadOrigin | null; freshMs: number | null } = { showMs: null, showFrom: null, freshMs: null };
  private lastSwitch: LoadTiming['lastSwitch'] = null;

  constructor(
    private readonly instanceId: number,
    private readonly now: Clock = () => performance.now(),
  ) {
    this.createdAt = this.now();
    mark('tide:create', { instanceId });
  }

  /** A (re)load of the primary series started under generation `gen`. */
  begin(gen: number, symbol: string, interval: Interval): void {
    // until something is on screen every (re)load is part of the initial show, timed from creation
    const initial = this.first.showMs === null;
    this.run = {
      gen,
      symbol,
      interval,
      startedAt: initial ? this.createdAt : this.now(),
      initial,
      pendingShow: null,
      pendingFresh: false,
      showMs: null,
      showFrom: null,
      freshMs: null,
    };
  }

  /**
   * Bars of generation `gen` were merged into the primary series. `confirmed`: the source vouched
   * for them in this page session (a network answer, or a cache entry still inside its freshness).
   */
  arrived(gen: number, from: LoadOrigin, confirmed = from !== 'cache'): void {
    const r = this.run;
    if (!r || r.gen !== gen) return;
    if (r.showMs === null && r.pendingShow === null) r.pendingShow = from;
    if (confirmed && r.freshMs === null) r.pendingFresh = true;
  }

  /** A chart frame was drawn for generation `gen`; `hasBars` = the plot shows candles. */
  frame(gen: number, hasBars: boolean): void {
    const r = this.run;
    if (!r || r.gen !== gen || !hasBars) return;
    const t = this.now() - r.startedAt;
    if (r.pendingShow !== null && r.showMs === null) {
      r.showMs = t;
      r.showFrom = r.pendingShow;
      if (r.initial) this.first = { ...this.first, showMs: t, showFrom: r.pendingShow };
      mark('tide:first-show', { instanceId: this.instanceId, symbol: r.symbol, interval: r.interval, from: r.pendingShow, initial: r.initial, ms: t });
    }
    if (r.pendingFresh && r.freshMs === null) {
      r.freshMs = t;
      if (r.initial) this.first = { ...this.first, freshMs: t };
      mark('tide:first-fresh', { instanceId: this.instanceId, symbol: r.symbol, interval: r.interval, initial: r.initial, ms: t });
    }
    r.pendingShow = null;
    r.pendingFresh = false;
    if (!r.initial) this.lastSwitch = { symbol: r.symbol, interval: r.interval, showMs: r.showMs, showFrom: r.showFrom, freshMs: r.freshMs };
  }

  snapshot(): LoadTiming {
    return {
      firstShowMs: this.first.showMs,
      firstShowFrom: this.first.showFrom,
      firstFreshMs: this.first.freshMs,
      lastSwitch: this.lastSwitch ? { ...this.lastSwitch } : null,
    };
  }
}
