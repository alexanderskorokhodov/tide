/**
 * Profile diff for preview: a flat, ordered list of leaf changes. Indicators are matched by id,
 * so reordering does not look like a change and added/removed indicators are explicit.
 */
import type { ChartProfile } from './model';

export interface ProfileChange {
  readonly path: string;
  readonly kind: 'changed' | 'added' | 'removed';
  readonly before: unknown;
  readonly after: unknown;
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

function walk(path: string, a: Json | undefined, b: Json | undefined, out: ProfileChange[]): void {
  if (a === undefined && b === undefined) return;
  if (a === undefined) {
    out.push({ path, kind: 'added', before: undefined, after: b });
    return;
  }
  if (b === undefined) {
    out.push({ path, kind: 'removed', before: a, after: undefined });
    return;
  }
  const isObj = (v: Json) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (isObj(a) && isObj(b)) {
    const ao = a as { [k: string]: Json };
    const bo = b as { [k: string]: Json };
    const keys = [...Object.keys(ao), ...Object.keys(bo).filter((k) => !(k in ao))];
    for (const k of keys) walk(`${path}.${k}`, ao[k], bo[k], out);
    return;
  }
  if (JSON.stringify(a) !== JSON.stringify(b)) out.push({ path, kind: 'changed', before: a, after: b });
}

export function diffProfiles(before: ChartProfile, after: ChartProfile): ProfileChange[] {
  const out: ProfileChange[] = [];
  const strip = (p: ChartProfile) => {
    const { indicators: _i, version: _v, ...rest } = p;
    return JSON.parse(JSON.stringify(rest)) as Json;
  };
  walk('$', strip(before), strip(after), out);
  const bi = new Map(before.indicators.map((x) => [x.id, x]));
  const ai = new Map(after.indicators.map((x) => [x.id, x]));
  for (const [id, x] of bi) {
    walk(`$.indicators[id=${id}]`, JSON.parse(JSON.stringify(x)) as Json, ai.has(id) ? (JSON.parse(JSON.stringify(ai.get(id))) as Json) : undefined, out);
  }
  for (const [id, x] of ai) if (!bi.has(id)) out.push({ path: `$.indicators[id=${id}]`, kind: 'added', before: undefined, after: x });
  return out;
}
