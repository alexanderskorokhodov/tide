/**
 * Indicators bounded context — specification language.
 *
 * An IndicatorSpec is a *semantic* description: which formula, which parameters, which price
 * source, which initialization and warm-up conventions. It never names a library, a vendor or
 * a script language. Two indicators with the same name but different seed/variance/flat-range
 * conventions are different specs (see docs/indicators.md, ADR-002).
 */
import type { Diagnostic, Result } from '../shared';
import { diag, err, isInteger, isFiniteNumber, isPlainObject, ok } from '../shared';

export type IndicatorKind = 'SMA' | 'EMA' | 'RSI' | 'MACD' | 'BB';
export const INDICATOR_KINDS: readonly IndicatorKind[] = ['SMA', 'EMA', 'RSI', 'MACD', 'BB'];

/** Price field taken from each bar. Volume is deliberately excluded in v0.1 (see docs/indicators.md §VWAP). */
export type PriceSource = 'open' | 'high' | 'low' | 'close' | 'hl2' | 'hlc3' | 'ohlc4';
export const PRICE_SOURCES: readonly PriceSource[] = ['open', 'high', 'low', 'close', 'hl2', 'hlc3', 'ohlc4'];

/** How an EMA recursion is initialized. */
export type EmaSeed =
  /** E_{p-1} = mean(x_0..x_{p-1}); undefined before. Native default. */
  | 'sma'
  /** E_0 = x_0; defined from the first sample (TradingView pine_ema reference pseudo-code). */
  | 'first';

/** RSI value when both average gain and average loss are 0 (perfectly flat window). */
export type RsiFlatPolicy = 'neutral50' | 'max100' | 'unavailable';

export type StdDevKind = 'population' | 'sample';

export interface SmaParams { readonly period: number }
export interface EmaParams { readonly period: number; readonly seed: EmaSeed }
export interface RsiParams { readonly period: number; readonly flat: RsiFlatPolicy }
export interface MacdParams { readonly fast: number; readonly slow: number; readonly signal: number; readonly seed: EmaSeed }
export interface BbParams { readonly period: number; readonly multiplier: number; readonly deviation: StdDevKind }

export type IndicatorParameters =
  | ({ readonly kind: 'SMA' } & SmaParams)
  | ({ readonly kind: 'EMA' } & EmaParams)
  | ({ readonly kind: 'RSI' } & RsiParams)
  | ({ readonly kind: 'MACD' } & MacdParams)
  | ({ readonly kind: 'BB' } & BbParams);

/**
 * Warm-up policy: what the engine shows while the formula is not yet "stable".
 *  - 'natural': emit a value as soon as the formula defines one (e.g. EMA seed 'first' emits from bar 0).
 *  - 'fullPeriod': additionally hide values until the indicator has consumed its full look-back
 *    (EMA seed 'first' then starts at bar p-1; for SMA/BB/RSI it changes nothing).
 */
export type WarmupPolicy = 'natural' | 'fullPeriod';

/**
 * What happens on a bar whose source value is missing (null / NaN / ±Infinity).
 *  - 'skip': bar keeps its slot on the time axis, output is null, state is not advanced.
 *            (Matches the documented Pine remark "na values in the source series are ignored".)
 *  - 'reset': output is null and state restarts; warm-up begins again after the gap.
 */
export type MissingValuePolicy = 'skip' | 'reset';

export interface CalculationPolicy {
  readonly warmup: WarmupPolicy;
  readonly missing: MissingValuePolicy;
}

export const DEFAULT_POLICY: CalculationPolicy = Object.freeze({ warmup: 'natural', missing: 'skip' });

export interface IndicatorSpec {
  /** Spec schema version (bumped when parameter semantics change). */
  readonly specVersion: 1;
  readonly params: IndicatorParameters;
  readonly source: PriceSource;
  readonly policy: CalculationPolicy;
}

export type OutputUnit = 'price' | 'price_difference' | 'index_0_100';

export interface OutputDescriptor {
  readonly id: string;
  readonly label: string;
  readonly unit: OutputUnit;
}

export interface IndicatorDescriptor {
  readonly kind: IndicatorKind;
  readonly title: string;
  readonly outputs: readonly OutputDescriptor[];
  /** Overlay on the price pane (same unit as price) or separate pane. */
  readonly placement: 'overlay' | 'separate';
  readonly defaults: IndicatorParameters;
}

export const PERIOD_MIN = 1;
export const PERIOD_MAX = 1000;
export const MULTIPLIER_MAX = 10;

export const INDICATOR_CATALOG: Readonly<Record<IndicatorKind, IndicatorDescriptor>> = Object.freeze({
  SMA: {
    kind: 'SMA',
    title: 'Simple moving average',
    outputs: [{ id: 'value', label: 'SMA', unit: 'price' }],
    placement: 'overlay',
    defaults: { kind: 'SMA', period: 20 },
  },
  EMA: {
    kind: 'EMA',
    title: 'Exponential moving average',
    outputs: [{ id: 'value', label: 'EMA', unit: 'price' }],
    placement: 'overlay',
    defaults: { kind: 'EMA', period: 20, seed: 'sma' },
  },
  RSI: {
    kind: 'RSI',
    title: 'Relative strength index (Wilder)',
    outputs: [{ id: 'value', label: 'RSI', unit: 'index_0_100' }],
    placement: 'separate',
    defaults: { kind: 'RSI', period: 14, flat: 'neutral50' },
  },
  MACD: {
    kind: 'MACD',
    title: 'Moving average convergence/divergence',
    outputs: [
      { id: 'macd', label: 'MACD', unit: 'price_difference' },
      { id: 'signal', label: 'Signal', unit: 'price_difference' },
      { id: 'histogram', label: 'Histogram', unit: 'price_difference' },
    ],
    placement: 'separate',
    defaults: { kind: 'MACD', fast: 12, slow: 26, signal: 9, seed: 'sma' },
  },
  BB: {
    kind: 'BB',
    title: 'Bollinger Bands',
    outputs: [
      { id: 'middle', label: 'Basis', unit: 'price' },
      { id: 'upper', label: 'Upper', unit: 'price' },
      { id: 'lower', label: 'Lower', unit: 'price' },
    ],
    placement: 'overlay',
    defaults: { kind: 'BB', period: 20, multiplier: 2, deviation: 'population' },
  },
});

/** Number of confirmed valid samples after which every output is defined (under 'natural' warm-up for seed 'sma'). */
export function lookback(params: IndicatorParameters): number {
  switch (params.kind) {
    case 'SMA':
    case 'EMA':
    case 'BB':
      return params.period;
    case 'RSI':
      return params.period + 1;
    case 'MACD':
      return params.slow + params.signal - 1;
  }
}

const PARAM_KEYS: Record<IndicatorKind, readonly string[]> = {
  SMA: ['kind', 'period'],
  EMA: ['kind', 'period', 'seed'],
  RSI: ['kind', 'period', 'flat'],
  MACD: ['kind', 'fast', 'slow', 'signal', 'seed'],
  BB: ['kind', 'period', 'multiplier', 'deviation'],
};

function readPeriod(raw: Record<string, unknown>, key: string, path: string, out: Diagnostic[], fallback: number): number {
  const v = raw[key];
  if (v === undefined) return fallback;
  if (!isInteger(v) || v < PERIOD_MIN || v > PERIOD_MAX) {
    out.push(diag('error', 'PARAM_OUT_OF_RANGE', `${key} must be an integer in [${PERIOD_MIN}, ${PERIOD_MAX}]`, { path: `${path}.${key}` }));
    return fallback;
  }
  return v;
}

function readEnum<T extends string>(raw: Record<string, unknown>, key: string, allowed: readonly T[], path: string, out: Diagnostic[], fallback: T): T {
  const v = raw[key];
  if (v === undefined) return fallback;
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    out.push(diag('error', 'PARAM_INVALID', `${key} must be one of: ${allowed.join(', ')}`, { path: `${path}.${key}` }));
    return fallback;
  }
  return v as T;
}

/**
 * Validates untrusted parameters and fills documented defaults. Unknown keys are errors here:
 * a parameter we do not understand could change the math, so it is never silently dropped.
 */
export function parseParameters(raw: unknown, path = 'params'): Result<IndicatorParameters, Diagnostic[]> {
  const out: Diagnostic[] = [];
  if (!isPlainObject(raw)) return err([diag('error', 'PARAM_INVALID', 'parameters must be an object', { path })]);
  const kind = raw.kind;
  if (typeof kind !== 'string' || !(INDICATOR_KINDS as readonly string[]).includes(kind)) {
    return err([diag('error', 'UNKNOWN_INDICATOR', `unsupported indicator kind: ${String(kind)}`, { path: `${path}.kind` })]);
  }
  const k = kind as IndicatorKind;
  for (const key of Object.keys(raw)) {
    if (!PARAM_KEYS[k].includes(key)) out.push(diag('error', 'UNKNOWN_PARAMETER', `parameter "${key}" is not defined for ${k}`, { path: `${path}.${key}` }));
  }
  let params: IndicatorParameters;
  const d = INDICATOR_CATALOG[k].defaults;
  switch (k) {
    case 'SMA':
      params = { kind: 'SMA', period: readPeriod(raw, 'period', path, out, (d as SmaParams).period) };
      break;
    case 'EMA':
      params = { kind: 'EMA', period: readPeriod(raw, 'period', path, out, (d as EmaParams).period), seed: readEnum(raw, 'seed', ['sma', 'first'] as const, path, out, 'sma') };
      break;
    case 'RSI':
      params = { kind: 'RSI', period: readPeriod(raw, 'period', path, out, (d as RsiParams).period), flat: readEnum(raw, 'flat', ['neutral50', 'max100', 'unavailable'] as const, path, out, 'neutral50') };
      break;
    case 'MACD': {
      const m = d as MacdParams;
      params = {
        kind: 'MACD',
        fast: readPeriod(raw, 'fast', path, out, m.fast),
        slow: readPeriod(raw, 'slow', path, out, m.slow),
        signal: readPeriod(raw, 'signal', path, out, m.signal),
        seed: readEnum(raw, 'seed', ['sma', 'first'] as const, path, out, 'sma'),
      };
      if (params.fast >= params.slow) out.push(diag('error', 'PARAM_INVALID', 'MACD requires fast < slow', { path: `${path}.fast` }));
      break;
    }
    case 'BB': {
      const b = d as BbParams;
      const mult = raw.multiplier === undefined ? b.multiplier : raw.multiplier;
      let multiplier = b.multiplier;
      if (!isFiniteNumber(mult) || mult <= 0 || mult > MULTIPLIER_MAX) {
        out.push(diag('error', 'PARAM_OUT_OF_RANGE', `multiplier must be a number in (0, ${MULTIPLIER_MAX}]`, { path: `${path}.multiplier` }));
      } else multiplier = mult;
      params = {
        kind: 'BB',
        period: readPeriod(raw, 'period', path, out, b.period),
        multiplier,
        deviation: readEnum(raw, 'deviation', ['population', 'sample'] as const, path, out, 'population'),
      };
      if (params.deviation === 'sample' && params.period < 2) out.push(diag('error', 'PARAM_INVALID', 'sample deviation requires period >= 2', { path: `${path}.period` }));
      break;
    }
  }
  return out.some((x) => x.severity === 'error') ? err(out) : ok(params);
}

/** Parses an untrusted spec object: { params, source?, policy? }. */
export function parseSpec(raw: unknown, path = 'spec'): Result<IndicatorSpec, Diagnostic[]> {
  if (!isPlainObject(raw)) return err([diag('error', 'SPEC_INVALID', 'indicator spec must be an object', { path })]);
  const out: Diagnostic[] = [];
  for (const key of Object.keys(raw)) {
    if (!['specVersion', 'params', 'source', 'policy'].includes(key)) out.push(diag('error', 'UNKNOWN_FIELD', `unknown spec field "${key}"`, { path: `${path}.${key}` }));
  }
  if (raw.specVersion !== undefined && raw.specVersion !== 1) out.push(diag('error', 'UNSUPPORTED_SPEC_VERSION', `specVersion ${String(raw.specVersion)} is not supported`, { path: `${path}.specVersion` }));
  const p = parseParameters(raw.params, `${path}.params`);
  if (!p.ok) out.push(...p.error);
  const source = readEnum(raw, 'source', PRICE_SOURCES, path, out, 'close');
  let policy: CalculationPolicy = DEFAULT_POLICY;
  if (raw.policy !== undefined) {
    if (!isPlainObject(raw.policy)) out.push(diag('error', 'SPEC_INVALID', 'policy must be an object', { path: `${path}.policy` }));
    else {
      for (const key of Object.keys(raw.policy)) {
        if (key !== 'warmup' && key !== 'missing') out.push(diag('error', 'UNKNOWN_FIELD', `unknown policy field "${key}"`, { path: `${path}.policy.${key}` }));
      }
      policy = {
        warmup: readEnum(raw.policy, 'warmup', ['natural', 'fullPeriod'] as const, `${path}.policy`, out, 'natural'),
        missing: readEnum(raw.policy, 'missing', ['skip', 'reset'] as const, `${path}.policy`, out, 'skip'),
      };
    }
  }
  if (out.some((x) => x.severity === 'error') || !p.ok) return err(out);
  return ok({ specVersion: 1, params: p.value, source, policy });
}

/** Convenience constructor for trusted code (tests, catalog, importers). Throws on invalid input. */
export function makeSpec(params: Partial<IndicatorParameters> & { kind: IndicatorKind }, source: PriceSource = 'close', policy: Partial<CalculationPolicy> = {}): IndicatorSpec {
  const r = parseSpec({ params, source, policy: { ...DEFAULT_POLICY, ...policy } });
  if (!r.ok) throw new Error(`invalid indicator spec: ${r.error.map((d) => d.message).join('; ')}`);
  return r.value;
}

/** Stable, human-readable identifier, e.g. "EMA(20,close,seed=sma)". */
export function describeSpec(spec: IndicatorSpec): string {
  const p = spec.params;
  switch (p.kind) {
    case 'SMA':
      return `SMA(${p.period},${spec.source})`;
    case 'EMA':
      return `EMA(${p.period},${spec.source},seed=${p.seed})`;
    case 'RSI':
      return `RSI(${p.period},${spec.source},flat=${p.flat})`;
    case 'MACD':
      return `MACD(${p.fast},${p.slow},${p.signal},${spec.source},seed=${p.seed})`;
    case 'BB':
      return `BB(${p.period},${p.multiplier},${spec.source},${p.deviation})`;
  }
}
