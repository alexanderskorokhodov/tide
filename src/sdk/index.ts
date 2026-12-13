/**
 * Tide public SDK entry point. The returned object exposes only the documented operations;
 * raw series and internal structures are not reachable from the facade.
 */
// Default typography = Twelve Data's: Montserrat (text) and Roboto Mono (numbers), self-hosted from
// the open-licensed @fontsource packages (OFL-1.1) — bundled, no request to a font CDN.
import '@fontsource/montserrat/400.css';
import '@fontsource/montserrat/500.css';
import '@fontsource/montserrat/600.css';
import '@fontsource/montserrat/700.css';
import '@fontsource/roboto-mono/400.css';
import '@fontsource/roboto-mono/500.css';
import '@fontsource/roboto-mono/700.css';
import './tide.css';
import './tide-disclosure.css';
import { TideChart } from './tide';
import type { Tide, TideOptions, TideEventMap, TideEventName } from './types';

export type * from './types';
import { TwelveDataSource as TwelveDataSourceImpl } from '../data/twelveDataSource';
import { ianaZone } from '../platform/zone';
import { browserLanguages } from '../platform/locale';
import { resolveLocale, type ResolvedLocale } from './i18n';

export type { ResolvedLocale as TideResolvedLocale };

/**
 * The language Tide will use for `TideOptions.locale` (default 'auto'), so a host page can match
 * its own texts to the widget (ADR-0016). Pass the same `languages` as `TideOptions.messages` keys
 * if you add catalogs.
 */
export function detectLocale(locale?: string, languages: readonly string[] = ['en', 'ru']): ResolvedLocale {
  return resolveLocale(locale, browserLanguages(), languages);
}

/** Twelve Data source wired with the platform's IANA zone rules (the core needs no tz database). */
export class TwelveDataSource extends TwelveDataSourceImpl {
  /**
   * @param options.logoUrl original Twelve Data logo for light backgrounds, served by the host.
   * @param options.logoUrlOnDark original variant for dark backgrounds (optional).
   */
  constructor(options: { logoUrl?: string; logoUrlOnDark?: string } = {}) {
    super(ianaZone, options);
  }
}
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
    getAnalytics: () => chart.analytics(),
    setRules: guard((rules) => {
      if (!Array.isArray(rules)) throw new TypeError('setRules: expected an array of rules');
      return chart.setSignalRules(rules);
    }, { accepted: [], rejected: [] }),
    onSignal(listener) {
      if (destroyed || typeof listener !== 'function') return () => {};
      return chart.on('signal', listener);
    },
    getSignals: () => chart.signalsState(),
    destroy() {
      if (destroyed) return;
      chart.destroy();
      destroyed = true;
    },
  };
  return Object.freeze(api);
}
