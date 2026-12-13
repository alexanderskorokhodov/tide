/**
 * ChartProfile parsing & validation of UNTRUSTED input (files, clipboard, host storage).
 *
 * Order of defenses (docs/chart-profile.md §Security):
 *  1. size limit on the text (bytes), JSON.parse as data only (no reviver, no eval);
 *  2. structural pre-scan: depth, node count, array/string length, prototype-pollution keys,
 *     credential-like keys, raw market-data keys → fatal errors (the file is not "cleaned");
 *  3. migration of older schema versions; future versions are rejected (no silent downgrade);
 *  4. allowlist reader that builds a NEW object from known fields only. Unknown fields are
 *     reported (warning, or error in strict mode) and never copied.
 */
import type { Diagnostic } from '../shared';
import { FORBIDDEN_OBJECT_KEYS, diag, hasErrors, isFiniteNumber, isInteger, isPlainObject, utf8ByteLength } from '../shared';
import { INDICATOR_CATALOG, INDICATOR_KINDS, parseSpec } from '../indicators';
import type { IndicatorKind } from '../indicators';
import type {
  ChartProfile, ChartType, Color, GridLines, IndicatorConfiguration, LayerVisibility, LineStyle, PriceScaleMode, ThemeColors, ThemeMode,
} from './model';
import { LAYER_KEYS, LIMITS, PROFILE_FORMAT, PROFILE_SCHEMA_VERSION, THEME_COLOR_KEYS, defaultProfile } from './model';
import { migrateToCurrent } from './migrate';

export interface ValidationOptions {
  /** Unknown fields become errors instead of warnings. */
  readonly strict?: boolean;
}

export interface ProfileValidationResult {
  /** True when there are no error diagnostics and `profile` is set. */
  readonly ok: boolean;
  readonly profile: ChartProfile | null;
  readonly diagnostics: readonly Diagnostic[];
  /** Dotted paths of input fields that were not understood and therefore not applied. */
  readonly ignoredPaths: readonly string[];
  /** Original schema version when a migration ran. */
  readonly migratedFrom: number | null;
}

/* ---------------------------------------------------------------- colors */

const HEX = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const RGB = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*(0|1|0?\.\d{1,4}|1\.0{1,4})\s*)?\)$/;

/**
 * Accepts only #rgb, #rgba, #rrggbb, #rrggbbaa, rgb(r,g,b), rgba(r,g,b,a). Returns canonical
 * lowercase #rrggbb / #rrggbbaa (alpha dropped when fully opaque), or null. Named colors, url(),
 * var(), expressions and anything else are refused so a profile can never inject CSS.
 */
export function parseColor(input: unknown): Color | null {
  if (typeof input !== 'string' || input.length > 40) return null;
  const s = input.trim();
  const h = HEX.exec(s);
  if (h) {
    let hex = h[1].toLowerCase();
    if (hex.length <= 4) hex = hex.split('').map((c) => c + c).join('');
    if (hex.length === 8 && hex.endsWith('ff')) hex = hex.slice(0, 6);
    return `#${hex}`;
  }
  const m = RGB.exec(s);
  if (m) {
    const [r, g, b] = [m[1], m[2], m[3]].map(Number);
    if (r > 255 || g > 255 || b > 255) return null;
    const a = m[4] === undefined ? 1 : Number(m[4]);
    const to2 = (n: number) => n.toString(16).padStart(2, '0');
    const base = `#${to2(r)}${to2(g)}${to2(b)}`;
    return a >= 1 ? base : base + to2(Math.round(a * 255));
  }
  return null;
}

/* ---------------------------------------------------------------- pre-scan */

const SENSITIVE_KEY = /(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|^token$|secret|password|passwd|credential|authorization|cookie|session[_-]?id|private[_-]?key)/i;
const MARKET_DATA_KEY = /^(bars|candles|ohlcv?|quotes|ticks|prices|history|timeseries|time_series|values)$/i;

function preScan(raw: unknown, out: Diagnostic[]): void {
  let nodes = 0;
  const walk = (v: unknown, path: string, depth: number): void => {
    if (hasErrors(out) && out.length > 20) return;
    nodes++;
    if (nodes > LIMITS.maxNodes) {
      if (nodes === LIMITS.maxNodes + 1) out.push(diag('error', 'TOO_MANY_NODES', `profile has more than ${LIMITS.maxNodes} JSON values`, { path }));
      return;
    }
    if (depth > LIMITS.maxDepth) {
      out.push(diag('error', 'TOO_DEEP', `nesting deeper than ${LIMITS.maxDepth}`, { path }));
      return;
    }
    if (typeof v === 'string' && v.length > LIMITS.maxStringLength) {
      out.push(diag('error', 'STRING_TOO_LONG', `string longer than ${LIMITS.maxStringLength} characters`, { path }));
    } else if (Array.isArray(v)) {
      if (v.length > LIMITS.maxArrayLength) {
        out.push(diag('error', 'ARRAY_TOO_LONG', `array longer than ${LIMITS.maxArrayLength} items (profiles never carry data series)`, { path }));
        return;
      }
      v.forEach((x, i) => walk(x, `${path}[${i}]`, depth + 1));
    } else if (v !== null && typeof v === 'object') {
      for (const key of Object.keys(v)) {
        const p = path ? `${path}.${key}` : key;
        if (FORBIDDEN_OBJECT_KEYS.has(key)) out.push(diag('error', 'FORBIDDEN_KEY', `key "${key}" is not allowed (prototype pollution guard)`, { path: p }));
        else if (SENSITIVE_KEY.test(key)) out.push(diag('error', 'SENSITIVE_FIELD', `"${key}" looks like a credential; profiles must not carry secrets — remove it and re-import`, { path: p }));
        else if (MARKET_DATA_KEY.test(key)) out.push(diag('error', 'MARKET_DATA_FIELD', `"${key}" looks like market data; profiles carry appearance only`, { path: p }));
        else walk((v as Record<string, unknown>)[key], p, depth + 1);
      }
    }
  };
  walk(raw, '$', 0);
}

/* ---------------------------------------------------------------- reader */

class Reader {
  readonly diags: Diagnostic[] = [];
  readonly ignored: string[] = [];
  private readonly strict: boolean;

  constructor(strict: boolean) {
    this.strict = strict;
  }

  error(code: string, message: string, path: string): void {
    this.diags.push(diag('error', code, message, { path }));
  }

  /** Object with an allowlist of keys. Missing → null (caller uses defaults). Wrong type → error. */
  obj(v: unknown, path: string, keys: readonly string[]): Record<string, unknown> | null {
    if (v === undefined) return null;
    if (!isPlainObject(v)) {
      this.error('WRONG_TYPE', 'expected an object', path);
      return null;
    }
    for (const key of Object.keys(v)) {
      if (!keys.includes(key)) {
        const p = `${path}.${key}`;
        this.ignored.push(p);
        this.diags.push(diag(this.strict ? 'error' : 'warning', 'UNKNOWN_FIELD', `unknown field "${key}" is not supported and was not applied`, { path: p }));
      }
    }
    return v;
  }

  bool(o: Record<string, unknown> | null, key: string, path: string, fallback: boolean): boolean {
    const v = o?.[key];
    if (v === undefined) return fallback;
    if (typeof v !== 'boolean') {
      this.error('WRONG_TYPE', 'expected true/false', `${path}.${key}`);
      return fallback;
    }
    return v;
  }

  int(o: Record<string, unknown> | null, key: string, path: string, min: number, max: number, fallback: number): number {
    const v = o?.[key];
    if (v === undefined) return fallback;
    if (!isInteger(v) || v < min || v > max) {
      this.error('OUT_OF_RANGE', `expected an integer in [${min}, ${max}]`, `${path}.${key}`);
      return fallback;
    }
    return v;
  }

  num(o: Record<string, unknown> | null, key: string, path: string, min: number, max: number, fallback: number): number {
    const v = o?.[key];
    if (v === undefined) return fallback;
    if (!isFiniteNumber(v) || v < min || v > max) {
      this.error('OUT_OF_RANGE', `expected a number in [${min}, ${max}]`, `${path}.${key}`);
      return fallback;
    }
    return v;
  }

  enumv<T extends string>(o: Record<string, unknown> | null, key: string, path: string, allowed: readonly T[], fallback: T): T {
    const v = o?.[key];
    if (v === undefined) return fallback;
    if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
      this.diags.push(diag('error', 'UNSUPPORTED_VALUE', `"${String(v)}" is not supported; expected one of ${allowed.join(', ')}`, { path: `${path}.${key}` }));
      return fallback;
    }
    return v as T;
  }

  str(o: Record<string, unknown> | null, key: string, path: string, maxLen: number, fallback: string): string {
    const v = o?.[key];
    if (v === undefined) return fallback;
    // Control characters are refused (no hidden text / terminal escapes in a name shown by hosts).
    if (typeof v !== 'string' || v.length > maxLen || /[\u0000-\u001f\u007f]/.test(v)) {
      this.error('INVALID_STRING', `expected text up to ${maxLen} characters without control characters`, `${path}.${key}`);
      return fallback;
    }
    return v;
  }

  color(o: Record<string, unknown> | null, key: string, path: string, fallback: Color): Color {
    const v = o?.[key];
    if (v === undefined) return fallback;
    const c = parseColor(v);
    if (c === null) {
      this.error('INVALID_COLOR', `"${String(v).slice(0, 40)}" is not an accepted color (#rgb, #rrggbb, #rrggbbaa, rgb(), rgba())`, `${path}.${key}`);
      return fallback;
    }
    return c;
  }
}

/* ---------------------------------------------------------------- sections */

const LINE_STYLES: readonly LineStyle[] = ['solid', 'dashed', 'dotted'];
const ID_RE = /^[a-z0-9_-]{1,32}$/;

/** Default per-output colors for indicators without explicit style. */
const INDICATOR_PALETTE = ['#0a66d6', '#b0560b', '#6b3fb5', '#0b7a75'];

function readGrid(r: Reader, raw: unknown, path: string, fallback: GridLines): GridLines {
  const o = r.obj(raw, path, ['visible', 'style']);
  return { visible: r.bool(o, 'visible', path, fallback.visible), style: r.enumv(o, 'style', path, LINE_STYLES, fallback.style) };
}

function readIndicators(r: Reader, raw: unknown, path: string): IndicatorConfiguration[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    r.error('WRONG_TYPE', 'expected an array', path);
    return [];
  }
  if (raw.length > LIMITS.maxIndicators) r.error('TOO_MANY_INDICATORS', `at most ${LIMITS.maxIndicators} indicators`, path);
  const out: IndicatorConfiguration[] = [];
  const ids = new Set<string>();
  raw.slice(0, LIMITS.maxIndicators).forEach((item, i) => {
    const p = `${path}[${i}]`;
    const o = r.obj(item, p, ['id', 'spec', 'visible', 'style']);
    if (o === null) {
      if (item === undefined) r.error('WRONG_TYPE', 'expected an object', p);
      return;
    }
    const id = o.id;
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      r.error('INVALID_ID', 'id must match [a-z0-9_-]{1,32}', `${p}.id`);
      return;
    }
    if (ids.has(id)) {
      r.error('DUPLICATE_ID', `indicator id "${id}" is used twice`, `${p}.id`);
      return;
    }
    ids.add(id);
    const kind = isPlainObject(o.spec) && isPlainObject(o.spec.params) ? o.spec.params.kind : undefined;
    if (typeof kind === 'string' && !(INDICATOR_KINDS as readonly string[]).includes(kind)) {
      // A whole indicator we cannot compute: reported as unsupported, not silently dropped.
      r.ignored.push(p);
      r.diags.push(diag('warning', 'UNSUPPORTED_INDICATOR', `indicator kind "${kind}" is not supported by this Tide version and was not applied`, { path: `${p}.spec.params.kind` }));
      return;
    }
    const spec = parseSpec(o.spec, `${p}.spec`);
    if (!spec.ok) {
      r.diags.push(...spec.error);
      return;
    }
    const outputs = INDICATOR_CATALOG[spec.value.params.kind as IndicatorKind].outputs;
    const so = r.obj(o.style, `${p}.style`, ['colors', 'lineWidth', 'lineStyle']);
    const co = r.obj(so?.colors, `${p}.style.colors`, outputs.map((x) => x.id));
    const colors: Record<string, Color> = {};
    outputs.forEach((x, j) => (colors[x.id] = r.color(co, x.id, `${p}.style.colors`, INDICATOR_PALETTE[(out.length + j) % INDICATOR_PALETTE.length])));
    out.push({
      id,
      spec: spec.value,
      visible: r.bool(o, 'visible', p, true),
      style: { colors, lineWidth: r.int(so, 'lineWidth', `${p}.style`, 1, 4, 2), lineStyle: r.enumv(so, 'lineStyle', `${p}.style`, LINE_STYLES, 'solid') },
    });
  });
  return out;
}

function readCurrent(r: Reader, raw: Record<string, unknown>): ChartProfile {
  const root = r.obj(raw, '$', ['format', 'schemaVersion', 'revision', 'name', 'theme', 'chart', 'priceScale', 'timeScale', 'indicators', 'layers']) ?? {};
  const themeRaw = r.obj(root.theme, '$.theme', ['mode', 'colors', 'grid']);
  const mode = r.enumv<ThemeMode>(themeRaw, 'mode', '$.theme', ['light', 'dark'], 'light');
  const d = defaultProfile(mode);
  const colorsRaw = r.obj(themeRaw?.colors, '$.theme.colors', THEME_COLOR_KEYS);
  const colors = {} as Record<keyof ThemeColors, Color>;
  for (const key of THEME_COLOR_KEYS) colors[key] = r.color(colorsRaw, key, '$.theme.colors', d.theme.colors[key]);
  const gridRaw = r.obj(themeRaw?.grid, '$.theme.grid', ['vertical', 'horizontal']);
  const chartRaw = r.obj(root.chart, '$.chart', ['type', 'candleStyle']);
  const candlesRaw = r.obj(chartRaw?.candleStyle, '$.chart.candleStyle', ['showWicks', 'showBorders']);
  const psRaw = r.obj(root.priceScale, '$.priceScale', ['mode', 'position', 'autoScale']);
  const tsRaw = r.obj(root.timeScale, '$.timeScale', ['rightOffsetBars', 'barSpacingPx', 'showSeconds', 'hourCycle']);
  const layersRaw = r.obj(root.layers, '$.layers', LAYER_KEYS);
  const layers = {} as Record<keyof LayerVisibility, boolean>;
  for (const key of LAYER_KEYS) layers[key] = r.bool(layersRaw, key, '$.layers', d.layers[key]);
  return {
    format: PROFILE_FORMAT,
    version: { schemaVersion: PROFILE_SCHEMA_VERSION, revision: r.int(root, 'revision', '$', 0, LIMITS.maxRevision, 0) },
    name: r.str(root, 'name', '$', LIMITS.maxNameLength, d.name),
    theme: {
      mode,
      colors,
      grid: { vertical: readGrid(r, gridRaw?.vertical, '$.theme.grid.vertical', d.theme.grid.vertical), horizontal: readGrid(r, gridRaw?.horizontal, '$.theme.grid.horizontal', d.theme.grid.horizontal) },
    },
    chart: {
      type: r.enumv<ChartType>(chartRaw, 'type', '$.chart', ['candles', 'bars', 'line', 'area'], d.chart.type),
      candleStyle: { showWicks: r.bool(candlesRaw, 'showWicks', '$.chart.candleStyle', true), showBorders: r.bool(candlesRaw, 'showBorders', '$.chart.candleStyle', true) },
    },
    priceScale: {
      mode: r.enumv<PriceScaleMode>(psRaw, 'mode', '$.priceScale', ['linear', 'log', 'percent'], d.priceScale.mode),
      position: r.enumv(psRaw, 'position', '$.priceScale', ['left', 'right'] as const, d.priceScale.position),
      autoScale: r.bool(psRaw, 'autoScale', '$.priceScale', d.priceScale.autoScale),
    },
    timeScale: {
      rightOffsetBars: r.int(tsRaw, 'rightOffsetBars', '$.timeScale', 0, 100, d.timeScale.rightOffsetBars),
      barSpacingPx: r.num(tsRaw, 'barSpacingPx', '$.timeScale', 1, 50, d.timeScale.barSpacingPx),
      showSeconds: r.bool(tsRaw, 'showSeconds', '$.timeScale', d.timeScale.showSeconds),
      hourCycle: r.enumv(tsRaw, 'hourCycle', '$.timeScale', ['h23', 'h12'] as const, d.timeScale.hourCycle),
    },
    indicators: readIndicators(r, root.indicators, '$.indicators'),
    layers,
  };
}

/* ---------------------------------------------------------------- entry points */

function result(r: Reader, profile: ChartProfile | null, migratedFrom: number | null, extra: Diagnostic[] = []): ProfileValidationResult {
  const diagnostics = [...extra, ...r.diags];
  const okv = !hasErrors(diagnostics) && profile !== null;
  return { ok: okv, profile: okv ? profile : null, diagnostics, ignoredPaths: r.ignored.slice(), migratedFrom };
}

/** Validates an already-parsed value (e.g. from host storage). Never throws. */
export function validateProfile(raw: unknown, options: ValidationOptions = {}): ProfileValidationResult {
  const r = new Reader(options.strict ?? false);
  const pre: Diagnostic[] = [];
  preScan(raw, pre);
  if (hasErrors(pre)) return result(r, null, null, pre);
  if (!isPlainObject(raw)) return result(r, null, null, [diag('error', 'WRONG_TYPE', 'a profile must be a JSON object', { path: '$' })]);
  if (raw.format !== PROFILE_FORMAT) {
    return result(r, null, null, [diag('error', 'UNKNOWN_FORMAT', `"format" must be "${PROFILE_FORMAT}"; use an import adapter for other formats`, { path: '$.format' })]);
  }
  const v = raw.schemaVersion;
  if (!isInteger(v) || v < 1) return result(r, null, null, [diag('error', 'MISSING_SCHEMA_VERSION', 'schemaVersion must be a positive integer', { path: '$.schemaVersion' })]);
  if (v > PROFILE_SCHEMA_VERSION) {
    return result(r, null, null, [diag('error', 'FUTURE_SCHEMA_VERSION', `schemaVersion ${v} is newer than supported (${PROFILE_SCHEMA_VERSION}); update Tide instead of downgrading silently`, { path: '$.schemaVersion' })]);
  }
  let current: Record<string, unknown> = raw;
  const migrationDiags: Diagnostic[] = [];
  if (v < PROFILE_SCHEMA_VERSION) {
    const m = migrateToCurrent(raw, v);
    migrationDiags.push(...m.diagnostics);
    r.ignored.push(...m.ignoredPaths);
    if (m.value === null) return result(r, null, v, migrationDiags);
    current = m.value;
  }
  return result(r, readCurrent(r, current), v < PROFILE_SCHEMA_VERSION ? v : null, migrationDiags);
}

/** Parses profile text from an untrusted source. Never throws. */
export function parseProfileText(text: string, options: ValidationOptions = {}): ProfileValidationResult {
  const r = new Reader(false);
  if (typeof text !== 'string') return result(r, null, null, [diag('error', 'WRONG_TYPE', 'profile text must be a string')]);
  const bytes = utf8ByteLength(text);
  if (bytes > LIMITS.maxBytes) return result(r, null, null, [diag('error', 'TOO_LARGE', `profile is ${bytes} bytes; limit is ${LIMITS.maxBytes}`)]);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return result(r, null, null, [diag('error', 'MALFORMED_JSON', `not valid JSON: ${(e as Error).message.slice(0, 160)}`)]);
  }
  return validateProfile(raw, options);
}
