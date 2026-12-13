/**
 * Semantic mapper: Pine AST (restricted subset) → Tide IndicatorSpec[] + CompatibilityReport.
 *
 * This is an anti-corruption layer, not an interpreter: it never evaluates price data, never
 * generates code, and only recognizes a closed list of call shapes. Any construct outside the
 * list rejects the whole script (no partial indicator scripts — ADR-004).
 * Semantics were checked against the Pine v6 reference manual (rendered 2026-12-13):
 *   ta.sma: "sum of last y values of x, divided by y";
 *   ta.ema: alpha = 2/(length+1), reference pine_ema seeds with the first source value
 *           (`na(sum[1]) ? src : ...`) — NOT with an SMA;
 *   ta.rsi: reference pine_rsi = 100 - 100 / (1 + rma(up, len) / rma(down, len)), where
 *           pine_rma seeds with ta.sma (= Wilder RSI with SMA seed);
 *   all: "na values in the source series are ignored".
 */
import type { Diagnostic } from '../../domain/shared';
import { diag, hasErrors } from '../../domain/shared';
import type { IndicatorSpec, PriceSource } from '../../domain/indicators';
import { PERIOD_MAX, PERIOD_MIN, describeSpec, makeSpec } from '../../domain/indicators';
import type { CompatibilityReport, ImportResult, MappingEntry, UnsupportedFeature } from '../../domain/compatibility';
import { makeResult } from '../../domain/compatibility';
import type { Arg, Expr, Program } from './parser';
import { parsePine } from './parser';
import { PINE_LIMITS } from './lexer';

export interface PinePlot {
  readonly title: string | null;
  readonly spec: IndicatorSpec;
  /** Canonical #rrggbb / #rrggbbaa or null (Tide default). */
  readonly color: string | null;
  readonly lineWidth: number;
  /** The Pine call it came from, e.g. "ta.ema(close, 20)". */
  readonly external: string;
}

export interface PineImportValue {
  readonly title: string;
  readonly shortTitle: string | null;
  readonly overlay: boolean;
  readonly plots: readonly PinePlot[];
}

/** Built-in color constants, verified against https://www.tradingview.com/pine-script-docs/visuals/colors/ (2026-12-13). */
export const PINE_COLOR_CONSTANTS: Readonly<Record<string, string>> = Object.freeze({
  'color.aqua': '#00bcd4', 'color.black': '#363a45', 'color.blue': '#2196f3', 'color.fuchsia': '#e040fb',
  'color.gray': '#787b86', 'color.green': '#4caf50', 'color.lime': '#00e676', 'color.maroon': '#880e4f',
  'color.navy': '#311b92', 'color.olive': '#808000', 'color.orange': '#ff9800', 'color.purple': '#9c27b0',
  'color.red': '#f23645', 'color.silver': '#b2b5be', 'color.teal': '#089981', 'color.white': '#ffffff',
  'color.yellow': '#fdd835',
});

const SOURCES: Readonly<Record<string, PriceSource>> = { open: 'open', high: 'high', low: 'low', close: 'close', hl2: 'hl2', hlc3: 'hlc3', ohlc4: 'ohlc4' };

/** Parameter lists from the Pine v6 reference (order matters for positional arguments). */
const SIGNATURES = {
  indicator: ['title', 'shorttitle', 'overlay', 'format', 'precision', 'scale', 'max_bars_back', 'timeframe', 'timeframe_gaps', 'explicit_plot_zorder', 'max_lines_count', 'max_labels_count', 'max_boxes_count', 'calc_bars_count', 'max_polylines_count', 'dynamic_requests', 'behind_chart'],
  plot: ['series', 'title', 'color', 'linewidth', 'style', 'trackprice', 'histbase', 'offset', 'join', 'editable', 'show_last', 'display', 'format', 'precision', 'force_overlay', 'linestyle'],
  'ta.sma': ['source', 'length'],
  'ta.ema': ['source', 'length'],
  'ta.rsi': ['source', 'length'],
  'input.int': ['defval', 'title', 'minval', 'maxval', 'step', 'tooltip', 'inline', 'group', 'confirm', 'display', 'active'],
  'input.source': ['defval', 'title', 'tooltip', 'inline', 'group', 'display', 'active', 'confirm'],
  'color.new': ['color', 'transp'],
  'color.rgb': ['red', 'green', 'blue', 'transp'],
} as const;

const SUPPORTED_ARGS: Record<keyof typeof SIGNATURES, readonly string[]> = {
  indicator: ['title', 'shorttitle', 'overlay'],
  plot: ['series', 'title', 'color', 'linewidth', 'style'],
  'ta.sma': ['source', 'length'],
  'ta.ema': ['source', 'length'],
  'ta.rsi': ['source', 'length'],
  'input.int': ['defval', 'title', 'minval', 'maxval', 'step', 'tooltip', 'inline', 'group'],
  'input.source': ['defval', 'title', 'tooltip', 'inline', 'group'],
  'color.new': ['color', 'transp'],
  'color.rgb': ['red', 'green', 'blue', 'transp'],
};

const ARG_REASONS: Record<string, string> = {
  timeframe: 'multi-timeframe calculation changes which bars are used',
  offset: 'shifting a plot changes which value is shown on each bar',
  format: 'value formatting is not part of IndicatorSpec',
  precision: 'value formatting is not part of IndicatorSpec',
  scale: 'separate scale placement is decided by Tide from the output unit',
  max_bars_back: 'history buffer hints are not needed by the native engine',
  options: 'option lists are not supported',
};

type Value =
  | { readonly kind: 'int'; readonly value: number; readonly external: string }
  | { readonly kind: 'float'; readonly value: number }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'color'; readonly value: string; readonly external: string }
  | { readonly kind: 'source'; readonly source: PriceSource; readonly external: string }
  | { readonly kind: 'series'; readonly spec: IndicatorSpec; readonly external: string }
  | { readonly kind: 'plotstyle'; readonly value: string };

interface Ctx {
  readonly diags: Diagnostic[];
  readonly mapped: MappingEntry[];
  readonly notes: Set<string>;
  readonly env: Map<string, Value>;
}

function at(e: { line: number; column: number }) {
  return { line: e.line, column: e.column };
}

function unsupportedCallCode(callee: string): [string, string] {
  if (callee === 'strategy' || callee.startsWith('strategy.')) return ['STRATEGY_NOT_SUPPORTED', 'trading strategies (orders, backtests) are out of scope'];
  if (callee.startsWith('request.')) return ['EXTERNAL_DATA_NOT_SUPPORTED', `${callee} requests other symbols/timeframes/data; the importer performs no data requests`];
  if (callee === 'alert' || callee === 'alertcondition') return ['ALERTS_NOT_SUPPORTED', 'alerts are out of scope'];
  if (callee === 'library') return ['LIBRARY_NOT_SUPPORTED', 'libraries are out of scope'];
  if (/^(plotshape|plotchar|plotarrow|plotcandle|plotbar|hline|fill|bgcolor|barcolor)$/.test(callee) || /^(label|line|box|table|polyline|linefill|chart)\./.test(callee)) {
    return ['DRAWING_NOT_SUPPORTED', `${callee} draws shapes/levels; only plot() of an indicator is supported`];
  }
  if (callee.startsWith('ta.')) return ['UNSUPPORTED_FUNCTION', `${callee} is not in the import subset v0.1 (only ta.sma, ta.ema and ta.rsi); native Tide MACD/BB can be added through a ChartProfile instead`];
  if (callee.startsWith('math.') || callee.startsWith('str.') || callee.startsWith('array.') || callee.startsWith('matrix.') || callee.startsWith('map.')) {
    return ['UNSUPPORTED_FUNCTION', `${callee} is not supported`];
  }
  return ['UNKNOWN_FUNCTION', `${callee} is not a recognized function of the import subset`];
}

/** Binds positional and named args to a signature; reports unknown/unsupported/duplicate ones. */
function bind(ctx: Ctx, callee: keyof typeof SIGNATURES, args: readonly Arg[], pos: { line: number; column: number }): Map<string, Expr> | null {
  const sig = SIGNATURES[callee] as readonly string[];
  const supported = SUPPORTED_ARGS[callee];
  const out = new Map<string, Expr>();
  let sawNamed = false;
  let ok = true;
  args.forEach((a, idx) => {
    let name = a.name;
    if (name === null) {
      if (sawNamed) {
        ctx.diags.push(diag('error', 'SYNTAX_ERROR', 'positional argument after a named argument', at(a)));
        ok = false;
        return;
      }
      if (idx >= sig.length) {
        ctx.diags.push(diag('error', 'TOO_MANY_ARGUMENTS', `${callee}() takes at most ${sig.length} arguments`, at(a)));
        ok = false;
        return;
      }
      name = sig[idx];
    } else sawNamed = true;
    if (!sig.includes(name)) {
      ctx.diags.push(diag('error', 'UNKNOWN_ARGUMENT', `${callee}() has no parameter "${name}"`, at(a)));
      ok = false;
      return;
    }
    if (!supported.includes(name)) {
      ctx.diags.push(diag('error', 'UNSUPPORTED_ARGUMENT', `${callee}(${name}=...) is not supported${Object.hasOwn(ARG_REASONS, name) ? `: ${ARG_REASONS[name]}` : ''}`, at(a)));
      ok = false;
      return;
    }
    if (out.has(name)) {
      ctx.diags.push(diag('error', 'DUPLICATE_ARGUMENT', `argument "${name}" given twice`, at(a)));
      ok = false;
      return;
    }
    out.set(name, a.value);
  });
  void pos;
  return ok ? out : null;
}

function evalExpr(ctx: Ctx, e: Expr): Value | null {
  switch (e.type) {
    case 'number':
      return e.isInt ? { kind: 'int', value: e.value, external: String(e.value) } : { kind: 'float', value: e.value };
    case 'string':
      return { kind: 'string', value: e.value };
    case 'bool':
      return { kind: 'bool', value: e.value };
    case 'color':
      return { kind: 'color', value: e.value.length === 9 && e.value.endsWith('ff') ? e.value.slice(0, 7) : e.value, external: e.value };
    case 'unsupported':
      // Syntax diagnostics were emitted by the parser; additionally name out-of-scope calls
      // (strategy, request.*, alerts, drawings) so the report says WHY, not only WHERE.
      if (e.callee && !Object.hasOwn(SIGNATURES, e.callee) && e.callee !== 'indicator' && e.callee !== 'plot') {
        const [code, msg] = unsupportedCallCode(e.callee);
        if (code !== 'UNKNOWN_FUNCTION') ctx.diags.push(diag('error', code, msg, at(e)));
      }
      return null;
    case 'name': {
      if (Object.hasOwn(SOURCES, e.name)) return { kind: 'source', source: SOURCES[e.name], external: e.name };
      if (Object.hasOwn(PINE_COLOR_CONSTANTS, e.name)) return { kind: 'color', value: PINE_COLOR_CONSTANTS[e.name], external: e.name };
      if (e.name === 'plot.style_line') return { kind: 'plotstyle', value: e.name };
      const v = ctx.env.get(e.name);
      if (v) return v;
      if (['volume', 'hlcc4', 'time', 'time_close', 'bar_index', 'open_interest'].includes(e.name)) {
        ctx.diags.push(diag('error', 'UNSUPPORTED_SOURCE', `source "${e.name}" is not supported (price sources: ${Object.keys(SOURCES).join(', ')})`, at(e)));
      } else if (e.name.startsWith('plot.style_')) {
        ctx.diags.push(diag('error', 'UNSUPPORTED_STYLE', `${e.name} is not supported (only plot.style_line)`, at(e)));
      } else if (e.name.startsWith('color.')) {
        ctx.diags.push(diag('error', 'UNSUPPORTED_COLOR', `${e.name} is not a built-in color constant`, at(e)));
      } else if (/^(barstate|syminfo|timeframe|session|strategy|chart)\./.test(e.name)) {
        ctx.diags.push(diag('error', 'UNSUPPORTED_BUILTIN', `${e.name} depends on runtime state and is not supported`, at(e)));
      } else {
        ctx.diags.push(diag('error', 'UNDEFINED_NAME', `"${e.name}" is not defined (variables must be assigned before use)`, at(e)));
      }
      return null;
    }
    case 'call':
      return evalCall(ctx, e);
  }
}

function describeArg(v: Value | null): string {
  if (v === null) return '?';
  switch (v.kind) {
    case 'source':
      return v.external;
    case 'int':
      return v.external;
    case 'series':
      return v.external;
    default:
      return String((v as { value?: unknown }).value);
  }
}

function evalCall(ctx: Ctx, e: Extract<Expr, { type: 'call' }>): Value | null {
  const callee = e.callee;
  if (callee === 'ta.sma' || callee === 'ta.ema' || callee === 'ta.rsi') {
    const b = bind(ctx, callee, e.args, e);
    if (!b) return null;
    const srcE = b.get('source');
    const lenE = b.get('length');
    if (!srcE || !lenE) {
      ctx.diags.push(diag('error', 'MISSING_ARGUMENT', `${callee}(source, length) requires both arguments`, at(e)));
      return null;
    }
    const src = evalExpr(ctx, srcE);
    const len = evalExpr(ctx, lenE);
    if (src === null || len === null) return null;
    if (src.kind === 'series') {
      ctx.diags.push(diag('error', 'UNSUPPORTED_COMPOSITION', `${callee} of another indicator (${src.external}) is not supported: the native engine takes a price source`, at(srcE)));
      return null;
    }
    if (src.kind !== 'source') {
      ctx.diags.push(diag('error', 'TYPE_ERROR', `${callee} source must be a price series (${Object.keys(SOURCES).join(', ')})`, at(srcE)));
      return null;
    }
    if (len.kind !== 'int') {
      ctx.diags.push(diag('error', len.kind === 'float' ? 'TYPE_ERROR' : 'NON_LITERAL_LENGTH', `${callee} length must be an integer literal or an input.int/variable bound to one`, at(lenE)));
      return null;
    }
    if (len.value < PERIOD_MIN || len.value > PERIOD_MAX) {
      ctx.diags.push(diag('error', 'PARAM_OUT_OF_RANGE', `length ${len.value} outside [${PERIOD_MIN}, ${PERIOD_MAX}]`, at(lenE)));
      return null;
    }
    const external = `${callee}(${describeArg(src)}, ${describeArg(len)})`;
    if (callee === 'ta.sma') {
      const spec = makeSpec({ kind: 'SMA', period: len.value }, src.source);
      ctx.mapped.push({ external, internal: describeSpec(spec), fidelity: 'exact', note: 'arithmetic mean of the last `length` values; undefined until `length` values exist' });
      ctx.notes.add('Missing values: Pine ignores na source values; Tide skips bars with a missing source (output null on that bar, state unchanged). Pine output on an na bar itself is not verified.');
      return { kind: 'series', spec, external };
    }
    if (callee === 'ta.rsi') {
      // Degenerate windows follow IEEE arithmetic of the documented formula: only gains → rs = +inf → 100;
      // no movement → 0/0 → undefined. Hence flat='unavailable' (Tide's native default is 'neutral50').
      const spec = makeSpec({ kind: 'RSI', period: len.value, flat: 'unavailable' }, src.source);
      ctx.mapped.push({
        external,
        internal: describeSpec(spec),
        fidelity: 'equivalent',
        note: 'matches the documented pine_rsi reference (Wilder RMA seeded with SMA); first value after `length` changes; flat window → no value; parity with the built-in on real data is not verified',
      });
      ctx.notes.add("ta.rsi is imported with flat='unavailable': a window with no price change has no value (0/0 in the reference formula). Tide's native default shows 50 there. The reference manual does not document the built-in's output for that case.");
      ctx.notes.add('RSI is always placed in a separate pane (0..100 scale), regardless of indicator(overlay=...).');
      return { kind: 'series', spec, external };
    }
    const spec = makeSpec({ kind: 'EMA', period: len.value, seed: 'first' }, src.source, { warmup: 'natural' });
    ctx.mapped.push({
      external,
      internal: describeSpec(spec),
      fidelity: 'equivalent',
      note: "matches the documented pine_ema reference (alpha = 2/(length+1), first value = source); parity with TradingView's built-in output on real data is not verified",
    });
    ctx.notes.add("ta.ema is imported with seed='first' (Pine reference pseudo-code). Tide's default EMA uses seed='sma'; the two differ during the first bars and converge geometrically (weight of the seed after n bars = (1 - alpha)^n).");
    return { kind: 'series', spec, external };
  }
  if (callee === 'input.int') {
    const b = bind(ctx, callee, e.args, e);
    if (!b) return null;
    const dv = b.get('defval');
    const v = dv ? evalExpr(ctx, dv) : null;
    if (!dv || v === null || v.kind !== 'int') {
      if (dv && v !== null) ctx.diags.push(diag('error', 'TYPE_ERROR', 'input.int defval must be an integer literal', at(dv)));
      else if (!dv) ctx.diags.push(diag('error', 'MISSING_ARGUMENT', 'input.int requires defval', at(e)));
      return null;
    }
    for (const bound of ['minval', 'maxval'] as const) {
      const be = b.get(bound);
      if (!be) continue;
      const bv = evalExpr(ctx, be);
      if (bv === null || (bv.kind !== 'int' && bv.kind !== 'float')) {
        ctx.diags.push(diag('error', 'TYPE_ERROR', `${bound} must be a number literal`, at(be)));
        return null;
      }
      if ((bound === 'minval' && v.value < bv.value) || (bound === 'maxval' && v.value > bv.value)) {
        ctx.diags.push(diag('error', 'PARAM_OUT_OF_RANGE', `defval ${v.value} violates ${bound}=${bv.value}`, at(be)));
        return null;
      }
    }
    ctx.mapped.push({ external: `input.int(${v.value})`, internal: `parameter value ${v.value}`, fidelity: 'exact', note: "default value is used; the Inputs-tab UI metadata (title, minval, step, group...) is not imported — parameters stay editable through Tide's IndicatorSpec" });
    return { kind: 'int', value: v.value, external: `input.int(${v.value})` };
  }
  if (callee === 'input.source') {
    const b = bind(ctx, callee, e.args, e);
    if (!b) return null;
    const dv = b.get('defval');
    const v = dv ? evalExpr(ctx, dv) : null;
    if (!dv || v === null || v.kind !== 'source') {
      if (dv && v !== null) ctx.diags.push(diag('error', 'TYPE_ERROR', 'input.source defval must be a price source', at(dv)));
      else if (!dv) ctx.diags.push(diag('error', 'MISSING_ARGUMENT', 'input.source requires defval', at(e)));
      return null;
    }
    ctx.mapped.push({ external: `input.source(${v.external})`, internal: `source ${v.source}`, fidelity: 'exact', note: 'default source is used; Inputs-tab metadata is not imported' });
    return { kind: 'source', source: v.source, external: v.external };
  }
  if (callee === 'color.new') {
    const b = bind(ctx, callee, e.args, e);
    if (!b) return null;
    const ce = b.get('color');
    const te = b.get('transp');
    const c = ce ? evalExpr(ctx, ce) : null;
    const t = te ? evalExpr(ctx, te) : null;
    if (c === null || c.kind !== 'color' || t === null || (t.kind !== 'int' && t.kind !== 'float') || t.value < 0 || t.value > 100) {
      ctx.diags.push(diag('error', 'TYPE_ERROR', 'color.new(color, transp) needs a color and a transparency literal in [0, 100]', at(e)));
      return null;
    }
    const alpha = Math.round((1 - t.value / 100) * 255);
    const value = alpha === 255 ? c.value.slice(0, 7) : c.value.slice(0, 7) + alpha.toString(16).padStart(2, '0');
    return { kind: 'color', value, external: `color.new(${c.external}, ${t.value})` };
  }
  if (callee === 'color.rgb') {
    const b = bind(ctx, callee, e.args, e);
    if (!b) return null;
    const parts = (['red', 'green', 'blue'] as const).map((k) => (b.get(k) ? evalExpr(ctx, b.get(k)!) : null));
    const te = b.get('transp');
    const t = te ? evalExpr(ctx, te) : { kind: 'int' as const, value: 0, external: '0' };
    if (parts.some((p) => p === null || p.kind !== 'int' || p.value < 0 || p.value > 255) || t === null || (t.kind !== 'int' && t.kind !== 'float') || t.value < 0 || t.value > 100) {
      ctx.diags.push(diag('error', 'TYPE_ERROR', 'color.rgb(r, g, b[, transp]) needs integer literals 0..255 and transp 0..100', at(e)));
      return null;
    }
    const hex = (n: number) => n.toString(16).padStart(2, '0');
    const alpha = Math.round((1 - t.value / 100) * 255);
    const base = `#${parts.map((p) => hex((p as { value: number }).value)).join('')}`;
    return { kind: 'color', value: alpha === 255 ? base : base + hex(alpha), external: 'color.rgb(...)' };
  }
  if (callee === 'indicator' || callee === 'plot') {
    ctx.diags.push(diag('error', 'SYNTAX_ERROR', `${callee}() must be a statement on its own line`, at(e)));
    return null;
  }
  const [code, msg] = unsupportedCallCode(callee);
  ctx.diags.push(diag('error', code, msg, at(e)));
  return null;
}

/** Maps a parsed program. Exported for tests; most callers use importPineScript. */
export function mapProgram(program: Program, parseDiagnostics: readonly Diagnostic[]): { value: PineImportValue | null; ctx: Ctx } {
  const ctx: Ctx = { diags: [...parseDiagnostics], mapped: [], notes: new Set(), env: new Map() };
  if (program.version === null) {
    ctx.diags.push(diag('error', 'MISSING_VERSION', 'add "//@version=6" (or 5): scripts without a version annotation use legacy semantics', { line: 1, column: 1 }));
  } else if (program.version < 5 || program.version > 6) {
    ctx.diags.push(diag('error', 'UNSUPPORTED_VERSION', `Pine v${program.version} is not supported (v5 and v6 only)`, { line: program.versionLine ?? 1, column: 1 }));
  }
  let title = '';
  let shortTitle: string | null = null;
  let overlay = false;
  let declared = false;
  const plots: PinePlot[] = [];
  const plottedNames = new Set<string>();

  program.statements.forEach((s, idx) => {
    if (s.type === 'assign') {
      if (s.op === ':=' || ctx.env.has(s.name)) {
        ctx.diags.push(diag('error', 'REASSIGNMENT_NOT_SUPPORTED', `"${s.name}" is reassigned; mutable variables are not supported`, at(s)));
        return;
      }
      if (Object.hasOwn(SOURCES, s.name) || s.name === 'ta' || s.name === 'color' || s.name === 'input') {
        ctx.diags.push(diag('error', 'SHADOWING_NOT_SUPPORTED', `"${s.name}" shadows a built-in name`, at(s)));
        return;
      }
      const v = evalExpr(ctx, s.value);
      if (v === null) return;
      if (s.declaredType === 'int' && v.kind !== 'int') ctx.diags.push(diag('error', 'TYPE_ERROR', `"${s.name}" is declared int`, at(s)));
      if (s.declaredType === 'float' && v.kind !== 'float' && v.kind !== 'int' && v.kind !== 'series') ctx.diags.push(diag('error', 'TYPE_ERROR', `"${s.name}" is declared float`, at(s)));
      ctx.env.set(s.name, v);
      return;
    }
    const e = s.expr;
    if (e.type !== 'call') {
      if (e.type === 'unsupported') evalExpr(ctx, e);
      else ctx.diags.push(diag('error', 'SYNTAX_ERROR', 'a statement must be an assignment, indicator(...) or plot(...)', at(s)));
      return;
    }
    if (e.callee === 'indicator') {
      if (declared) {
        ctx.diags.push(diag('error', 'DUPLICATE_DECLARATION', 'indicator() declared twice', at(e)));
        return;
      }
      declared = true;
      if (idx !== 0) ctx.diags.push(diag('error', 'DECLARATION_NOT_FIRST', 'indicator() must be the first statement', at(e)));
      const b = bind(ctx, 'indicator', e.args, e);
      if (!b) return;
      const t = b.get('title');
      const tv = t ? evalExpr(ctx, t) : null;
      if (!t || tv === null || tv.kind !== 'string') {
        ctx.diags.push(diag('error', 'MISSING_ARGUMENT', 'indicator() needs a string title', at(e)));
        return;
      }
      title = tv.value.slice(0, 80);
      const st = b.get('shorttitle');
      if (st) {
        const sv = evalExpr(ctx, st);
        if (sv?.kind === 'string') shortTitle = sv.value.slice(0, 40) || null;
        else ctx.diags.push(diag('error', 'TYPE_ERROR', 'shorttitle must be a string literal', at(st)));
      }
      const ov = b.get('overlay');
      if (ov) {
        const v = evalExpr(ctx, ov);
        if (v?.kind === 'bool') overlay = v.value;
        else ctx.diags.push(diag('error', 'TYPE_ERROR', 'overlay must be true or false', at(ov)));
      }
      ctx.mapped.push({ external: 'indicator(...)', internal: 'import metadata (title, overlay)', fidelity: 'exact' });
      return;
    }
    if (e.callee === 'strategy' || e.callee === 'library') {
      const [code, msg] = unsupportedCallCode(e.callee);
      ctx.diags.push(diag('error', code, msg, at(e)));
      return;
    }
    if (e.callee === 'plot') {
      if (!declared) ctx.diags.push(diag('error', 'DECLARATION_NOT_FIRST', 'plot() before indicator()', at(e)));
      if (plots.length >= PINE_LIMITS.maxPlots) {
        ctx.diags.push(diag('error', 'TOO_MANY_PLOTS', `at most ${PINE_LIMITS.maxPlots} plots`, at(e)));
        return;
      }
      const b = bind(ctx, 'plot', e.args, e);
      if (!b) return;
      const se = b.get('series');
      if (!se) {
        ctx.diags.push(diag('error', 'MISSING_ARGUMENT', 'plot() needs a series', at(e)));
        return;
      }
      const sv = evalExpr(ctx, se);
      if (sv === null) return;
      if (sv.kind === 'source') {
        ctx.diags.push(diag('error', 'NOT_AN_INDICATOR', `plot(${sv.external}) re-plots raw price; Tide already shows the price series`, at(se)));
        return;
      }
      if (sv.kind !== 'series') {
        ctx.diags.push(diag('error', 'TYPE_ERROR', 'plot() series must be ta.sma(...), ta.ema(...) or ta.rsi(...) (directly or via a variable)', at(se)));
        return;
      }
      if (se.type === 'name') plottedNames.add(se.name);
      let titleV: string | null = null;
      const te = b.get('title');
      if (te) {
        const tv = evalExpr(ctx, te);
        if (tv?.kind === 'string') titleV = tv.value.slice(0, 80);
        else ctx.diags.push(diag('error', 'TYPE_ERROR', 'plot title must be a string literal', at(te)));
      }
      let color: string | null = null;
      const ce = b.get('color');
      if (ce) {
        const cv = evalExpr(ctx, ce);
        if (cv?.kind === 'color') {
          color = cv.value;
          ctx.mapped.push({ external: `color ${cv.external}`, internal: `style.colors.value = ${cv.value}`, fidelity: 'exact' });
        } else if (cv !== null) ctx.diags.push(diag('error', 'TYPE_ERROR', 'plot color must be a color literal, color.<name>, color.new or color.rgb', at(ce)));
      }
      let lineWidth = 1;
      const we = b.get('linewidth');
      if (we) {
        const wv = evalExpr(ctx, we);
        if (wv?.kind === 'int' && wv.value >= 1 && wv.value <= 4) lineWidth = wv.value;
        else ctx.diags.push(diag('error', 'UNSUPPORTED_VALUE', 'linewidth must be an integer literal 1..4', at(we)));
      }
      const ste = b.get('style');
      if (ste) {
        const v = evalExpr(ctx, ste);
        if (v !== null && v.kind !== 'plotstyle') ctx.diags.push(diag('error', 'UNSUPPORTED_STYLE', 'only plot.style_line is supported', at(ste)));
      }
      plots.push({ title: titleV, spec: sv.spec, color, lineWidth, external: sv.external });
      ctx.mapped.push({ external: 'plot(...)', internal: 'IndicatorConfiguration (visible line)', fidelity: 'exact' });
      return;
    }
    // Any other call used as a statement.
    const v = evalExpr(ctx, e);
    if (v !== null) ctx.diags.push(diag('error', 'SYNTAX_ERROR', 'expression statement has no effect', at(e)));
  });

  if (!declared) ctx.diags.push(diag('error', 'MISSING_DECLARATION', 'the script must start with indicator(...)', { line: 1, column: 1 }));
  if (plots.length === 0 && !hasErrors(ctx.diags)) ctx.diags.push(diag('error', 'NOTHING_TO_IMPORT', 'no plot(ta.sma(...)), plot(ta.ema(...)) or plot(ta.rsi(...)) found'));
  for (const [name, v] of ctx.env) {
    if (v.kind === 'series' && !plottedNames.has(name)) ctx.diags.push(diag('warning', 'UNUSED_VALUE', `"${name}" is computed but never plotted; it is not imported`));
  }
  if (plots.length) {
    ctx.notes.add('Realtime semantics: Pine re-executes the open bar after rollback and commits only the closing tick; Tide evaluates the forming bar from confirmed state and commits on appendBar — equivalent for the supported ta.sma/ta.ema/ta.rsi (varip, which escapes rollback, is rejected).');
    ctx.notes.add('Values depend on the data feed: the same formula over a different OHLC source (e.g. Twelve Data vs the TradingView feed) gives different numbers.');
  }
  return { value: hasErrors(ctx.diags) ? null : { title, shortTitle, overlay, plots }, ctx };
}

function toUnsupported(diags: readonly Diagnostic[]): UnsupportedFeature[] {
  return diags
    .filter((d) => d.severity === 'error' && /NOT_SUPPORTED|UNSUPPORTED|UNKNOWN_FUNCTION|NOT_AN_INDICATOR/.test(d.code))
    .map((d) => ({ external: `${d.code}${d.line ? ` @${d.line}:${d.column}` : ''}`, reason: d.message }));
}

/** Entry point: restricted Pine text → IndicatorSpecs. Never partial: any unsupported construct rejects. */
export function importPineScript(source: string, provenance = 'user-supplied script'): ImportResult<PineImportValue> {
  if (typeof source !== 'string') source = '';
  const parsed = parsePine(source);
  const { value, ctx } = mapProgram(parsed.program, parsed.diagnostics);
  const report: CompatibilityReport = {
    format: 'pine-script-subset',
    provenance,
    mapped: ctx.mapped,
    unsupported: toUnsupported(ctx.diags),
    semanticNotes: [...ctx.notes],
    diagnostics: ctx.diags,
  };
  return makeResult(report, value, false);
}
