/**
 * Mapper: TradingView Advanced Charts *documented* widget options (`theme`, `overrides`) → Tide
 * ChartProfile. Anti-corruption adapter; the external key names never enter the domain model.
 *
 * Basis (read 2026-12-13, see docs/tradingview-mapping.md):
 *  - https://www.tradingview.com/charting-library-docs/latest/customization/overrides/chart-overrides/
 *  - .../api/enums/Charting_Library.ChartStyle  (Bar=0, Candle=1, Line=2, Area=3, HeikinAshi=8, HollowCandle=9, ...)
 *  - .../api/enums/Charting_Library.LineStyle   (Solid=0, Dotted=1, Dashed=2)
 * Scope and honesty limits:
 *  - this is NOT an import of tradingview.com user accounts/layouts (no official export exists for
 *    them, and saved layout JSON of Advanced Charts is undocumented/opaque); it maps the documented
 *    `overrides` object a host integrator configures for its own Advanced Charts widget;
 *  - verified only against self-made synthetic configurations — no official compatibility claim;
 *  - lossy by nature: results are 'partial' with every loss listed, and must be previewed.
 */
import { FORBIDDEN_OBJECT_KEYS, diag, isPlainObject, utf8ByteLength } from '../../domain/shared';
import type { Diagnostic } from '../../domain/shared';
import type { ChartProfile, ChartType, LineStyle, ThemeColors } from '../../domain/appearance';
import { LIMITS, defaultProfile, exportProfile, parseColor, parseProfileText } from '../../domain/appearance';
import type { CompatibilityReport, ImportResult, MappingEntry, UnsupportedFeature } from '../../domain/compatibility';
import { makeResult } from '../../domain/compatibility';

type Draft = {
  mode: 'light' | 'dark';
  colors: Partial<Record<keyof ThemeColors, string>>;
  grid: { vertical: { visible?: boolean; style?: LineStyle }; horizontal: { visible?: boolean; style?: LineStyle } };
  chartType?: ChartType;
  candleStyle: { showWicks?: boolean; showBorders?: boolean };
  priceScaleMode?: 'linear' | 'log' | 'percent';
};

interface Ctx {
  readonly draft: Draft;
  readonly mapped: MappingEntry[];
  readonly unsupported: UnsupportedFeature[];
  readonly diags: Diagnostic[];
  readonly notes: Set<string>;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface TvRule {
  readonly key: string;
  readonly target: string;
  readonly fidelity: 'exact' | 'approximate' | 'unsupported';
  readonly rule: string;
  readonly loss: string;
}

const LINE_STYLE: Record<number, LineStyle> = { 0: 'solid', 1: 'dotted', 2: 'dashed' };
const CHART_STYLE: Record<number, { type: ChartType; fidelity: 'exact' | 'approximate'; loss?: string }> = {
  0: { type: 'bars', fidelity: 'exact' },
  1: { type: 'candles', fidelity: 'exact' },
  2: { type: 'line', fidelity: 'exact' },
  3: { type: 'area', fidelity: 'exact' },
  9: { type: 'candles', fidelity: 'approximate', loss: 'hollow candles become filled candles' },
};

function color(ctx: Ctx, key: string, v: unknown, target: keyof ThemeColors): void {
  const c = parseColor(v);
  if (c === null) {
    ctx.diags.push(diag('warning', 'INVALID_COLOR', `${key}: "${String(v).slice(0, 40)}" is not a supported color literal; not applied`, { path: key }));
    ctx.unsupported.push({ external: key, reason: 'unsupported color syntax', loss: 'default Tide color kept' });
    return;
  }
  ctx.draft.colors[target] = c;
  ctx.mapped.push({ external: key, internal: `theme.colors.${target}`, fidelity: 'exact' });
}

function bool(ctx: Ctx, key: string, v: unknown, set: (b: boolean) => void, internal: string): void {
  if (typeof v !== 'boolean') {
    ctx.diags.push(diag('warning', 'WRONG_TYPE', `${key} must be true/false; not applied`, { path: key }));
    ctx.unsupported.push({ external: key, reason: 'wrong type' });
    return;
  }
  set(v);
  ctx.mapped.push({ external: key, internal, fidelity: 'exact' });
}

function gridStyle(ctx: Ctx, key: string, v: unknown, axis: 'vertical' | 'horizontal'): void {
  if (typeof v === 'number' && Object.hasOwn(LINE_STYLE, v)) {
    ctx.draft.grid[axis].style = LINE_STYLE[v];
    ctx.mapped.push({ external: key, internal: `theme.grid.${axis}.style`, fidelity: 'exact', note: `LineStyle ${v} → ${LINE_STYLE[v]}` });
  } else {
    ctx.unsupported.push({ external: key, reason: `line style ${String(v)} has no Tide equivalent (supported: 0 solid, 1 dotted, 2 dashed)`, loss: 'grid style left at default' });
  }
}

type Handler = (ctx: Ctx, key: string, v: unknown) => void;

/** Declarative mapping table; drives both the importer and docs/tradingview-mapping.md. */
const HANDLERS: Record<string, { rule: TvRule; apply: Handler }> = {};
function rule(key: string, target: string, fidelity: TvRule['fidelity'], text: string, loss: string, apply: Handler): void {
  HANDLERS[key] = { rule: { key, target, fidelity, rule: text, loss }, apply };
}

rule('paneProperties.background', 'theme.colors.background', 'exact', 'color literal → canonical hex', 'none (solid background)', (c, k, v) => {
  if (c.raw['paneProperties.backgroundType'] === 'gradient') return; // handled by the gradient rule
  color(c, k, v, 'background');
});
rule('paneProperties.backgroundType', 'theme.colors.background', 'approximate', '"solid" → no-op; "gradient" → background = gradient start color', 'gradient flattened to one color', (c, k, v) => {
  if (v === 'solid') {
    c.mapped.push({ external: k, internal: '(solid background)', fidelity: 'exact' });
    return;
  }
  if (v !== 'gradient') {
    c.unsupported.push({ external: k, reason: `unknown background type ${String(v)}` });
    return;
  }
  const start = parseColor(c.raw['paneProperties.backgroundGradientStartColor'] ?? c.raw['paneProperties.background']);
  if (start === null) {
    c.unsupported.push({ external: k, reason: 'gradient without a usable start color', loss: 'default background kept' });
    return;
  }
  c.draft.colors.background = start;
  c.mapped.push({ external: k, internal: 'theme.colors.background', fidelity: 'approximate', note: 'gradient flattened to its start color' });
});
rule('paneProperties.backgroundGradientStartColor', 'theme.colors.background', 'approximate', 'used only when backgroundType = "gradient"', 'see backgroundType', (c, k) => {
  if (c.raw['paneProperties.backgroundType'] !== 'gradient') c.unsupported.push({ external: k, reason: 'ignored: background is not a gradient' });
});
rule('paneProperties.backgroundGradientEndColor', '—', 'unsupported', 'not representable', 'gradient end color dropped', (c, k) => {
  c.unsupported.push({ external: k, reason: 'Tide backgrounds are solid', loss: 'gradient end color dropped' });
});
rule('paneProperties.horzGridProperties.color', 'theme.colors.grid', 'exact', 'color → grid color (Tide has one grid color)', 'if vertical color differs, it is lost', (c, k, v) => color(c, k, v, 'grid'));
rule('paneProperties.vertGridProperties.color', 'theme.colors.grid', 'approximate', 'used only if no horizontal grid color is given', 'one grid color for both axes', (c, k, v) => {
  const h = c.raw['paneProperties.horzGridProperties.color'];
  if (h === undefined) {
    color(c, k, v, 'grid');
    return;
  }
  if (parseColor(h) !== parseColor(v)) {
    c.unsupported.push({ external: k, reason: 'Tide uses a single grid color; the horizontal grid color was kept', loss: 'distinct vertical grid color' });
  } else c.mapped.push({ external: k, internal: 'theme.colors.grid', fidelity: 'exact', note: 'same as horizontal' });
});
rule('paneProperties.vertGridProperties.style', 'theme.grid.vertical.style', 'exact', 'LineStyle 0/1/2 → solid/dotted/dashed', 'other line styles', (c, k, v) => gridStyle(c, k, v, 'vertical'));
rule('paneProperties.horzGridProperties.style', 'theme.grid.horizontal.style', 'exact', 'LineStyle 0/1/2 → solid/dotted/dashed', 'other line styles', (c, k, v) => gridStyle(c, k, v, 'horizontal'));
rule('paneProperties.vertGridProperties.visible', 'theme.grid.vertical.visible', 'exact', 'boolean', 'none', (c, k, v) => bool(c, k, v, (b) => (c.draft.grid.vertical.visible = b), 'theme.grid.vertical.visible'));
rule('paneProperties.horzGridProperties.visible', 'theme.grid.horizontal.visible', 'exact', 'boolean', 'none', (c, k, v) => bool(c, k, v, (b) => (c.draft.grid.horizontal.visible = b), 'theme.grid.horizontal.visible'));
rule('paneProperties.crossHairProperties.color', 'theme.colors.crosshair', 'exact', 'color', 'none', (c, k, v) => color(c, k, v, 'crosshair'));
for (const sub of ['style', 'width', 'transparency']) {
  rule(`paneProperties.crossHairProperties.${sub}`, '—', 'unsupported', 'not representable', `crosshair ${sub}`, (c, k) => c.unsupported.push({ external: k, reason: `Tide has no crosshair ${sub} preference`, loss: `crosshair ${sub}` }));
}
rule('scalesProperties.textColor', 'theme.colors.text', 'exact', 'color', 'none', (c, k, v) => color(c, k, v, 'text'));
rule('scalesProperties.lineColor', '—', 'unsupported', 'not representable', 'scale border color', (c, k) => c.unsupported.push({ external: k, reason: 'Tide has no separate scale border color', loss: 'scale border color' }));
rule('scalesProperties.fontSize', '—', 'unsupported', 'not representable', 'scale font size', (c, k) => c.unsupported.push({ external: k, reason: 'typography belongs to the host design tokens, not to ChartProfile v2', loss: 'scale font size' }));
rule('mainSeriesProperties.style', 'chart.type', 'exact', 'ChartStyle 0 bars, 1 candles, 2 line, 3 area; 9 hollow → candles (approximate)', 'Heikin Ashi, Renko, Kagi, PnF, Baseline, etc.', (c, k, v) => {
  if (typeof v === 'number' && Object.hasOwn(CHART_STYLE, v)) {
    const m = CHART_STYLE[v];
    c.draft.chartType = m.type;
    c.mapped.push({ external: k, internal: 'chart.type', fidelity: m.fidelity, note: m.loss ?? `ChartStyle ${v} → ${m.type}` });
    return;
  }
  const reason = v === 8 ? 'Heikin Ashi transforms the price data itself (not a style); not supported' : `chart style ${String(v)} is not supported`;
  c.unsupported.push({ external: k, reason, loss: 'chart type left at candles' });
});
const CANDLE_COLORS: Record<string, keyof ThemeColors> = { upColor: 'candleUp', downColor: 'candleDown', wickUpColor: 'wickUp', wickDownColor: 'wickDown', borderUpColor: 'borderUp', borderDownColor: 'borderDown' };
for (const [sub, target] of Object.entries(CANDLE_COLORS)) {
  rule(`mainSeriesProperties.candleStyle.${sub}`, `theme.colors.${target}`, 'exact', 'color', 'none', (c, k, v) => color(c, k, v, target));
}
rule('mainSeriesProperties.candleStyle.drawWick', 'chart.candleStyle.showWicks', 'exact', 'boolean', 'none', (c, k, v) => bool(c, k, v, (b) => (c.draft.candleStyle.showWicks = b), 'chart.candleStyle.showWicks'));
rule('mainSeriesProperties.candleStyle.drawBorder', 'chart.candleStyle.showBorders', 'exact', 'boolean', 'none', (c, k, v) => bool(c, k, v, (b) => (c.draft.candleStyle.showBorders = b), 'chart.candleStyle.showBorders'));
rule('mainSeriesProperties.priceAxisProperties.log', 'priceScale.mode', 'exact', 'true → "log"', 'none', (c, k, v) => {
  if (v === true) {
    if (c.raw['mainSeriesProperties.priceAxisProperties.percentage'] === true) {
      c.unsupported.push({ external: k, reason: 'log and percentage both enabled; ambiguous', loss: 'price scale left linear' });
      return;
    }
    c.draft.priceScaleMode = 'log';
  }
  c.mapped.push({ external: k, internal: 'priceScale.mode', fidelity: 'exact' });
  c.notes.add('Advanced Charts documents that the price scale mode cannot be changed via applyOverrides; the mapping assumes widget-constructor overrides.');
});
rule('mainSeriesProperties.priceAxisProperties.percentage', 'priceScale.mode', 'approximate', 'true → "percent"', 'Tide percent scale is relative to an explicit anchor/first visible value; base semantics may differ', (c, k, v) => {
  if (v === true && c.raw['mainSeriesProperties.priceAxisProperties.log'] !== true) {
    c.draft.priceScaleMode = 'percent';
    c.mapped.push({ external: k, internal: 'priceScale.mode', fidelity: 'approximate', note: 'percent base semantics not verified to be identical' });
  } else if (v === false) c.mapped.push({ external: k, internal: 'priceScale.mode', fidelity: 'exact' });
});
for (const sub of ['indexedTo100', 'isInverted', 'alignLabels']) {
  rule(`mainSeriesProperties.priceAxisProperties.${sub}`, '—', 'unsupported', 'not representable', sub, (c, k) => c.unsupported.push({ external: k, reason: `${sub} has no ChartProfile v2 equivalent`, loss: sub }));
}

export const TV_MAPPING_TABLE: readonly TvRule[] = Object.freeze(Object.values(HANDLERS).map((h) => h.rule));

export interface TvImportOptions {
  /** Required provenance statement, e.g. "synthetic test fixture" or "host-authored config, rights confirmed". */
  readonly provenance: string;
}

/**
 * Input JSON: { "theme"?: "light" | "dark", "overrides"?: { "<dotted key>": value }, "studies_overrides"?: {...} }
 * Anything else at the top level is reported as unsupported.
 */
export function importTradingViewOverrides(text: string, options: TvImportOptions): ImportResult<ChartProfile> {
  const diags: Diagnostic[] = [];
  const report = (ctx: Partial<Ctx>, notes: string[] = []): CompatibilityReport => ({
    format: 'tradingview.advanced-charts.overrides',
    provenance: options.provenance,
    mapped: ctx.mapped ?? [],
    unsupported: ctx.unsupported ?? [],
    semanticNotes: notes,
    diagnostics: [...diags, ...(ctx.diags ?? [])],
  });
  if (typeof text !== 'string' || utf8ByteLength(text) > LIMITS.maxBytes) {
    diags.push(diag('error', 'TOO_LARGE', `input larger than ${LIMITS.maxBytes} bytes`));
    return makeResult(report({}), null, true);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    diags.push(diag('error', 'MALFORMED_JSON', `not valid JSON: ${(e as Error).message.slice(0, 160)}`));
    return makeResult(report({}), null, true);
  }
  if (!isPlainObject(raw)) {
    diags.push(diag('error', 'WRONG_TYPE', 'expected a JSON object'));
    return makeResult(report({}), null, true);
  }
  const unsupported: UnsupportedFeature[] = [];
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) diags.push(diag('error', 'FORBIDDEN_KEY', `key "${key}" is not allowed`, { path: key }));
    else if (!['theme', 'overrides', 'studies_overrides', '$comment'].includes(key)) unsupported.push({ external: key, reason: 'not a mapped widget option' });
  }
  const overrides = raw.overrides === undefined ? {} : raw.overrides;
  if (!isPlainObject(overrides)) diags.push(diag('error', 'WRONG_TYPE', '"overrides" must be an object of dotted keys', { path: 'overrides' }));
  else {
    const keys = Object.keys(overrides);
    if (keys.length > 500) diags.push(diag('error', 'TOO_MANY_KEYS', 'more than 500 override keys', { path: 'overrides' }));
    for (const k of keys) {
      const v = overrides[k];
      if (FORBIDDEN_OBJECT_KEYS.has(k) || k.split('.').some((p) => FORBIDDEN_OBJECT_KEYS.has(p))) diags.push(diag('error', 'FORBIDDEN_KEY', `key "${k}" is not allowed`, { path: `overrides.${k}` }));
      else if (k.length > 120 || !/^[A-Za-z0-9_.]+$/.test(k)) diags.push(diag('error', 'INVALID_KEY', 'override keys are dotted identifiers up to 120 characters', { path: 'overrides' }));
      else if (v !== null && typeof v === 'object') diags.push(diag('error', 'WRONG_TYPE', 'override values must be strings, numbers or booleans', { path: `overrides.${k}` }));
    }
  }
  if (raw.theme !== undefined && (typeof raw.theme !== 'string' || !['light', 'dark'].includes(raw.theme.toLowerCase()))) {
    diags.push(diag('error', 'UNSUPPORTED_VALUE', 'theme must be "light" or "dark"', { path: 'theme' }));
  }
  if (diags.some((d) => d.severity === 'error')) return makeResult(report({ unsupported }), null, true);

  const mode = raw.theme === undefined ? 'light' : ((raw.theme as string).toLowerCase() as 'light' | 'dark');
  const ctx: Ctx = {
    draft: { mode, colors: {}, grid: { vertical: {}, horizontal: {} }, candleStyle: {} },
    mapped: [],
    unsupported,
    diags: [],
    notes: new Set(['Verified only against synthetic configurations; this is not an official TradingView integration or a tradingview.com account import.']),
    raw: overrides as Record<string, unknown>,
  };
  if (raw.theme !== undefined) ctx.mapped.push({ external: 'theme', internal: 'theme.mode', fidelity: 'exact' });
  for (const [k, v] of Object.entries(overrides as Record<string, unknown>)) {
    const h = Object.hasOwn(HANDLERS, k) ? HANDLERS[k] : undefined;
    if (h) h.apply(ctx, k, v);
    else ctx.unsupported.push({ external: k, reason: 'no verified mapping in Tide (unknown or undocumented key)' });
  }
  if (raw.studies_overrides !== undefined) {
    const keys = isPlainObject(raw.studies_overrides) ? Object.keys(raw.studies_overrides) : ['studies_overrides'];
    for (const k of keys) ctx.unsupported.push({ external: `studies_overrides.${k}`, reason: 'indicator defaults are not mapped: study input names and formulas are not verified against Tide indicators', loss: 'indicator default' });
  }

  // Build through Tide's own validator so the result satisfies every ChartProfile invariant.
  const base = defaultProfile(mode, 'Imported appearance');
  const d = ctx.draft;
  const candidate = {
    ...JSON.parse(exportProfile(base)),
    theme: {
      mode,
      colors: { ...base.theme.colors, ...d.colors },
      grid: { vertical: { ...base.theme.grid.vertical, ...d.grid.vertical }, horizontal: { ...base.theme.grid.horizontal, ...d.grid.horizontal } },
    },
    chart: { type: d.chartType ?? base.chart.type, candleStyle: { ...base.chart.candleStyle, ...d.candleStyle } },
    priceScale: { ...base.priceScale, mode: d.priceScaleMode ?? base.priceScale.mode },
  };
  const v = parseProfileText(JSON.stringify(candidate), { strict: true });
  ctx.diags.push(...v.diagnostics);
  return makeResult(report(ctx, [...ctx.notes]), v.profile, true);
}
