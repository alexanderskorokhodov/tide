/**
 * Tide public SDK entry point. The returned object exposes only the documented operations;
 * raw series and internal structures are not reachable from the facade.
 */
import './tide.css';
import { TideChart } from './tide';
import type { Tide, TideOptions, TideEventMap, TideEventName } from './types';

export type * from './types';
export { FixtureSource } from '../data/fixtureSource';
export { TwelveDataSource } from '../data/twelveDataSource';
export type { DataSource, HistoryRequest, HistoryResponse, StreamMessage, SourceCapabilities } from '../data/source';
export { DataError } from '../data/source';

export function createTide(container: HTMLElement, options: TideOptions = {}): Tide {
  if (!(container instanceof HTMLElement)) throw new TypeError('createTide: container must be an HTMLElement');
  const chart = new TideChart(container, options);
  let destroyed = false;
  const guard = <A extends unknown[], R>(fn: (...a: A) => R, fallback: R) => (...a: A): R => (destroyed ? fallback : fn(...a));
  const api: Tide = {
    setSeries: guard((spec) => {
      if (!spec || typeof spec.symbol !== 'string' || !spec.symbol) throw new TypeError('setSeries: expected { symbol: string, interval? }');
      chart.setSeries(spec.symbol, spec.interval);
    }, undefined),
    setHistory: guard((bars, spec) => chart.setHistory(bars, spec), undefined),
    pushLiveUpdate: guard((u) => chart.pushLiveUpdate(u), undefined),
    setTimeframe: guard((i) => chart.setTimeframe(i), undefined),
    setChartType: guard((t) => chart.setChartType(t), undefined),
    setAnchor: guard((a) => {
      if (a !== null && (typeof a !== 'object' || !Number.isFinite(a.time))) throw new TypeError('setAnchor: expected { time: number } or null');
      chart.setAnchorTime(a ? a.time : null);
    }, undefined),
    setEvents: guard((evs) => chart.setEvents(evs), undefined),
    setComparison: guard((spec) => {
      if (spec === null) chart.setComparisonSymbols([]);
      else if (typeof spec !== 'object') throw new TypeError('setComparison: expected { symbols } | { mode: "events", eventIds } | null');
      else if ('mode' in spec) {
        if (!Array.isArray(spec.eventIds)) throw new TypeError('setComparison: eventIds must be an array');
        chart.setEventComparison(spec.eventIds.filter((x) => typeof x === 'string'));
      } else {
        if (!Array.isArray(spec.symbols)) throw new TypeError('setComparison: symbols must be an array');
        chart.setComparisonSymbols(spec.symbols.filter((x) => typeof x === 'string' && x.length > 0));
      }
    }, undefined),
    getSnapshot: () => chart.getSnapshot(),
    restoreSnapshot: guard((s) => chart.restoreSnapshot(s), { ok: false, reason: 'destroyed' }),
    resize: guard((w, h) => chart.resize(w, h), undefined),
    subscribe<K extends TideEventName>(event: K, listener: (p: TideEventMap[K]) => void) {
      if (destroyed) return () => {};
      return chart.on(event, listener);
    },
    getDiagnostics: () => chart.diagnostics(),
    destroy() {
      if (destroyed) return;
      chart.destroy();
      destroyed = true;
    },
  };
  return Object.freeze(api);
}
