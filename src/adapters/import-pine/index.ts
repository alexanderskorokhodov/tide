/** Restricted Pine Script import (anti-corruption adapter). See docs/pine-subset.md. */
export { importPineScript, PINE_COLOR_CONSTANTS } from './mapper';
export type { PineImportValue, PinePlot } from './mapper';
export { parsePine } from './parser';
export type { Program, Stmt, Expr, Arg } from './parser';
export { PINE_LIMITS } from './lexer';

export interface PineSubsetEntry {
  readonly construct: string;
  readonly status: 'supported' | 'rejected';
  readonly mapsTo: string;
  readonly note: string;
}

/** Machine-readable support matrix (also rendered in docs/pine-subset.md and the playground). */
export const PINE_SUBSET_MATRIX: readonly PineSubsetEntry[] = Object.freeze([
  { construct: '//@version=5, //@version=6', status: 'supported', mapsTo: '—', note: 'required; other versions rejected' },
  { construct: 'indicator(title, shorttitle=, overlay=)', status: 'supported', mapsTo: 'import metadata', note: 'any other indicator() argument is rejected (timeframe=, format=, max_bars_back=...)' },
  { construct: 'plot(series, title=, color=, linewidth=, style=plot.style_line)', status: 'supported', mapsTo: 'IndicatorConfiguration', note: 'series must be ta.sma/ta.ema/ta.rsi (directly or via variable); offset=, display=, other styles rejected' },
  { construct: 'ta.sma(source, length)', status: 'supported', mapsTo: 'SMA(period, source)', note: 'fidelity exact (same formula)' },
  { construct: 'ta.ema(source, length)', status: 'supported', mapsTo: "EMA(period, source, seed='first')", note: 'fidelity equivalent: matches documented pine_ema; built-in parity on real data not verified' },
  { construct: 'ta.rsi(source, length)', status: 'supported', mapsTo: "RSI(period, source, flat='unavailable')", note: 'fidelity equivalent: matches documented pine_rsi (Wilder, SMA seed); always a separate pane; flat window has no value' },
  { construct: 'length: integer literal | input.int(defval, ...) | variable', status: 'supported', mapsTo: 'period', note: 'range 1..1000; minval/maxval checked; Inputs-tab metadata not imported' },
  { construct: 'source: open high low close hl2 hlc3 ohlc4 | input.source(defval)', status: 'supported', mapsTo: 'PriceSource', note: 'volume, hlcc4, time, bar_index rejected' },
  { construct: 'name = expr, int/float name = expr', status: 'supported', mapsTo: 'binding', note: 'single assignment only; := and reassignment rejected' },
  { construct: 'colors: #RRGGBB[AA], color.<17 built-ins>, color.new(c, transp), color.rgb(r,g,b[,transp])', status: 'supported', mapsTo: 'style color', note: 'constants verified against Pine docs' },
  { construct: 'ta.macd / ta.bb / other ta.*', status: 'rejected', mapsTo: '—', note: 'native Tide MACD/BB exist; add via ChartProfile (tuple results are not supported)' },
  { construct: 'arithmetic, comparison, logical, ternary operators', status: 'rejected', mapsTo: '—', note: 'derived expressions would need a runtime' },
  { construct: 'history references x[1], na, nz', status: 'rejected', mapsTo: '—', note: '' },
  { construct: 'if / for / while / switch, indented blocks, user functions, methods, types', status: 'rejected', mapsTo: '—', note: '' },
  { construct: 'var / varip', status: 'rejected', mapsTo: '—', note: 'persistent / rollback-escaping state' },
  { construct: 'request.* (security, financial, ...)', status: 'rejected', mapsTo: '—', note: 'no network or external data' },
  { construct: 'strategy(), strategy.*, alert(), alertcondition()', status: 'rejected', mapsTo: '—', note: 'no trading or alerts' },
  { construct: 'import, library()', status: 'rejected', mapsTo: '—', note: 'no external code' },
  { construct: 'plotshape, hline, fill, bgcolor, label/line/box/table.*', status: 'rejected', mapsTo: '—', note: 'drawings out of scope' },
  { construct: 'tuple destructuring [a, b] = ...', status: 'rejected', mapsTo: '—', note: '' },
]);
