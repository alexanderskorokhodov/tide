/**
 * Schema migrations: pure functions raw(vN) → raw(vN+1), applied in sequence before the
 * current-version allowlist reader runs. A migration reads only fields it knows, reports
 * every field it cannot carry over, and makes implicit semantics explicit.
 *
 * Schema 1 is the initial draft format of this prototype (flat colors, implicit EMA seed).
 * No v1 files exist in the wild; the migration is real code exercised by fixtures so the
 * mechanism is proven before a second public version is ever needed.
 */
import type { Diagnostic } from '../shared';
import { diag, isPlainObject } from '../shared';
import { PROFILE_FORMAT } from './model';

export interface MigrationOutcome {
  readonly value: Record<string, unknown> | null;
  readonly diagnostics: readonly Diagnostic[];
  readonly ignoredPaths: readonly string[];
}

type Migration = (raw: Record<string, unknown>, d: Diagnostic[], ignored: string[]) => Record<string, unknown> | null;

const V1_KEYS = ['format', 'schemaVersion', 'revision', 'name', 'theme', 'colors', 'chartType', 'indicators'];
const V1_COLOR_MAP: Record<string, string[]> = {
  background: ['background'],
  text: ['text'],
  grid: ['grid'],
  up: ['candleUp', 'wickUp', 'borderUp'],
  down: ['candleDown', 'wickDown', 'borderDown'],
};
const V1_INDICATOR_KEYS = ['type', 'period', 'source', 'visible', 'color'];

const v1ToV2: Migration = (raw, d, ignored) => {
  for (const key of Object.keys(raw)) {
    if (!V1_KEYS.includes(key)) {
      ignored.push(`$.${key}`);
      d.push(diag('warning', 'UNKNOWN_FIELD', `unknown v1 field "${key}" was not migrated`, { path: `$.${key}` }));
    }
  }
  const colors: Record<string, unknown> = {};
  if (raw.colors !== undefined) {
    if (!isPlainObject(raw.colors)) {
      d.push(diag('error', 'WRONG_TYPE', 'v1 colors must be an object', { path: '$.colors' }));
      return null;
    }
    for (const [key, value] of Object.entries(raw.colors)) {
      const targets = Object.hasOwn(V1_COLOR_MAP, key) ? V1_COLOR_MAP[key] : undefined;
      if (!targets) {
        ignored.push(`$.colors.${key}`);
        d.push(diag('warning', 'UNKNOWN_FIELD', `unknown v1 color "${key}" was not migrated`, { path: `$.colors.${key}` }));
        continue;
      }
      for (const t of targets) colors[t] = value;
    }
  }
  const indicators: unknown[] = [];
  if (raw.indicators !== undefined) {
    if (!Array.isArray(raw.indicators)) {
      d.push(diag('error', 'WRONG_TYPE', 'v1 indicators must be an array', { path: '$.indicators' }));
      return null;
    }
    const used = new Set<string>();
    raw.indicators.forEach((item, i) => {
      const p = `$.indicators[${i}]`;
      if (!isPlainObject(item)) {
        d.push(diag('error', 'WRONG_TYPE', 'v1 indicator must be an object', { path: p }));
        return;
      }
      for (const key of Object.keys(item)) {
        if (!V1_INDICATOR_KEYS.includes(key)) {
          ignored.push(`${p}.${key}`);
          d.push(diag('warning', 'UNKNOWN_FIELD', `unknown v1 indicator field "${key}" was not migrated`, { path: `${p}.${key}` }));
        }
      }
      const type = typeof item.type === 'string' ? item.type : 'unknown';
      let id = `${type.toLowerCase().replace(/[^a-z0-9]/g, '')}${typeof item.period === 'number' ? item.period : ''}`.slice(0, 28) || 'ind';
      while (used.has(id)) id = `${id}x`;
      used.add(id);
      const params: Record<string, unknown> = { kind: type, period: item.period };
      if (type === 'EMA') {
        // v1 never stored the seed; the engine at the time always used the SMA seed.
        params.seed = 'sma';
        d.push(diag('info', 'MIGRATION_MADE_EXPLICIT', 'v1 EMA had an implicit SMA seed; now stored as seed="sma"', { path: `${p}.type` }));
      }
      const ind: Record<string, unknown> = { id, spec: { params, source: item.source ?? 'close' } };
      if (item.visible !== undefined) ind.visible = item.visible;
      if (item.color !== undefined) ind.style = { colors: { value: item.color } };
      indicators.push(ind);
    });
  }
  const out: Record<string, unknown> = {
    format: PROFILE_FORMAT,
    schemaVersion: 2,
    theme: { mode: raw.theme, colors },
    indicators,
  };
  if (raw.revision !== undefined) out.revision = raw.revision;
  if (raw.name !== undefined) out.name = raw.name;
  if (raw.chartType !== undefined) out.chart = { type: raw.chartType };
  d.push(diag('info', 'MIGRATED', 'profile migrated from schema 1 to schema 2'));
  return out;
};

const MIGRATIONS: Record<number, Migration> = { 1: v1ToV2 };

export function migrateToCurrent(raw: Record<string, unknown>, from: number): MigrationOutcome {
  const diagnostics: Diagnostic[] = [];
  const ignoredPaths: string[] = [];
  let cur: Record<string, unknown> | null = raw;
  for (let v = from; cur !== null && MIGRATIONS[v]; v++) cur = MIGRATIONS[v](cur, diagnostics, ignoredPaths);
  return { value: cur, diagnostics, ignoredPaths };
}
