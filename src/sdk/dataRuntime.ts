/**
 * Composition: one history runtime (bounded cache + request loader) per DataSource object.
 * The DataSource object is the host's authorization scope, so two widgets on the same source
 * share cached pages and coalesced requests, while two sources never share anything even for
 * the same ticker. Held weakly: when the host drops its source, the runtime goes with it.
 */
import type { DataSource } from '../data/source';
import { HistoryCache, DEFAULT_CACHE_LIMITS, DEFAULT_FRESHNESS, type FreshnessPolicy, type HistoryCacheLimits } from '../application/runtime/historyCache';
import { HistoryLoader } from '../application/runtime/historyLoader';

export interface HistoryRuntime {
  cache: HistoryCache;
  loader: HistoryLoader;
}

export interface HistoryRuntimeOptions {
  limits?: Partial<HistoryCacheLimits>;
  freshMs?: Partial<FreshnessPolicy>;
  maxConcurrent?: number;
}

const runtimes = new WeakMap<DataSource, HistoryRuntime>();

/** The first instance on a source fixes its cache limits; later options are ignored for it. */
export function historyRuntimeFor(source: DataSource, opts: HistoryRuntimeOptions = {}): HistoryRuntime {
  let rt = runtimes.get(source);
  if (!rt) {
    rt = {
      cache: new HistoryCache({ ...DEFAULT_CACHE_LIMITS, ...opts.limits }, { ...DEFAULT_FRESHNESS, ...opts.freshMs }),
      loader: new HistoryLoader(source, opts.maxConcurrent ?? 4),
    };
    runtimes.set(source, rt);
  }
  return rt;
}
