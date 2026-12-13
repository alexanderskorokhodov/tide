/**
 * application/runtime: bounded history cache with stale-while-revalidate metadata.
 *
 * - Holds OFFICIAL bars only: a provisional (forming / locally aggregated) bar is never cached,
 *   so a cached tail can never be shown as live and is always revalidated.
 * - Bounded three ways: series count, bars per series (newest kept), total bars — LRU eviction.
 * - Freshness is metadata (`fetchedAt` from the source), not a promise: a stale entry may be
 *   shown labelled `cached` with its as-of while the runtime revalidates it.
 * - Scope: one cache per DataSource object (the host's authorization scope); entries of
 *   different sources are never mixed even for the same ticker.
 * - Bars are held by reference (immutable by convention: stores replace, never mutate, a bar).
 * No clock, timers or I/O here: `now` is passed in.
 */
import type { Bar, Interval } from '../../core/shared';

export interface HistoryCacheLimits {
  maxSeries: number;
  maxBarsPerSeries: number;
  maxBars: number;
}

export const DEFAULT_CACHE_LIMITS: HistoryCacheLimits = { maxSeries: 16, maxBarsPerSeries: 20_000, maxBars: 200_000 };

/** How long a fetched page counts as fresh, per interval (ms). Configurable; not a provider SLA. */
export type FreshnessPolicy = Record<Interval, number>;

export const DEFAULT_FRESHNESS: FreshnessPolicy = {
  // receipt intervals (ADR-0015) are never cached: their bars are always provisional
  '1s': 0,
  '5s': 0,
  '15s': 0,
  '1min': 30_000,
  '5min': 60_000,
  '15min': 120_000,
  '1h': 300_000,
  '1day': 900_000,
  '1week': 3_600_000,
};

export interface CachedHistory {
  readonly key: string;
  readonly bars: readonly Bar[];
  /** Earliest available history was reached (false after trimming). */
  readonly earliestReached: boolean;
  /** When the source last answered for this series (source clock). 0 = never confirmed. */
  readonly fetchedAt: number;
  /** Source as-of of that answer. */
  readonly asOf: number | null;
}

export interface CacheLookup {
  entry: CachedHistory;
  fresh: boolean;
}

export interface HistoryCacheStats {
  series: number;
  bars: number;
  hits: number;
  staleHits: number;
  misses: number;
  evictions: number;
  limits: HistoryCacheLimits;
}

export function seriesCacheKey(symbol: string, interval: Interval): string {
  return `${symbol}|${interval}`;
}

export class HistoryCache {
  /** Map iteration order = LRU order (oldest first). */
  private readonly entries = new Map<string, CachedHistory>();
  private totalBars = 0;
  private hits = 0;
  private staleHits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(
    readonly limits: HistoryCacheLimits = DEFAULT_CACHE_LIMITS,
    readonly freshness: FreshnessPolicy = DEFAULT_FRESHNESS,
  ) {}

  /** Look up a series; touches LRU order and counts hit/stale/miss. */
  get(symbol: string, interval: Interval, now: number): CacheLookup | null {
    const key = seriesCacheKey(symbol, interval);
    const entry = this.entries.get(key);
    if (!entry || entry.bars.length === 0) {
      this.misses++;
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    const fresh = entry.fetchedAt > 0 && now - entry.fetchedAt <= this.freshness[interval];
    if (fresh) this.hits++;
    else this.staleHits++;
    return { entry, fresh };
  }

  /**
   * Store the official bars of a series (any order; provisional bars are dropped). Keeps the
   * newest `maxBarsPerSeries`. `fetchedAt`/`asOf` omitted = keep what the entry had (a write of
   * locally merged pages does not make old data fresh).
   */
  put(symbol: string, interval: Interval, data: { bars: readonly Bar[]; earliestReached: boolean; fetchedAt?: number; asOf?: number | null }): void {
    const key = seriesCacheKey(symbol, interval);
    const prev = this.entries.get(key);
    let bars = data.bars.filter((b) => !b.provisional);
    let earliestReached = data.earliestReached;
    if (bars.length > this.limits.maxBarsPerSeries) {
      bars = bars.slice(bars.length - this.limits.maxBarsPerSeries);
      earliestReached = false;
    }
    if (prev) {
      this.totalBars -= prev.bars.length;
      this.entries.delete(key);
    }
    if (bars.length === 0) return;
    const entry: CachedHistory = {
      key,
      // the same Bar objects as the series that wrote them (bars are never mutated in place):
      // a cached series costs one array of references, not a second copy of every bar
      bars: Object.freeze(bars),
      earliestReached,
      fetchedAt: data.fetchedAt ?? prev?.fetchedAt ?? 0,
      asOf: data.asOf !== undefined ? data.asOf : (prev?.asOf ?? null),
    };
    this.entries.set(key, entry);
    this.totalBars += bars.length;
    this.evict();
  }

  delete(symbol: string, interval: Interval): void {
    const key = seriesCacheKey(symbol, interval);
    const prev = this.entries.get(key);
    if (!prev) return;
    this.totalBars -= prev.bars.length;
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.totalBars = 0;
  }

  stats(): HistoryCacheStats {
    return {
      series: this.entries.size,
      bars: this.totalBars,
      hits: this.hits,
      staleHits: this.staleHits,
      misses: this.misses,
      evictions: this.evictions,
      limits: { ...this.limits },
    };
  }

  private evict(): void {
    for (const [key, e] of this.entries) {
      if (this.entries.size <= this.limits.maxSeries && this.totalBars <= this.limits.maxBars) break;
      // never evict the entry just written (it is last in LRU order) unless it alone breaks the cap
      if (this.entries.size === 1) break;
      this.entries.delete(key);
      this.totalBars -= e.bars.length;
      this.evictions++;
    }
  }
}

/**
 * Is a freshly fetched latest page continuous with a cached tail? If the newest page starts
 * after the last cached bar, the bars in between were never observed by us: the cache must be
 * dropped rather than merged, otherwise a "gap" would appear that is really just "not loaded".
 */
export function continuousWith(cachedBars: readonly Bar[], page: readonly Bar[]): boolean {
  if (cachedBars.length === 0 || page.length === 0) return true;
  const lastCached = cachedBars[cachedBars.length - 1].t;
  let first = Infinity;
  for (const b of page) if (b.t < first) first = b.t;
  return first <= lastCached;
}
