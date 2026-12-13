/**
 * Architecture fitness checks (lightweight, import-graph based). The stricter checker from
 * docs/architecture/boundaries.json targets a future domain/* layout and is not wired yet.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, dirname } from 'node:path';

const root = resolve(__dirname, '..');
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.ts$/.test(f) ? [p] : [];
  });
const imports = (file: string): string[] => {
  const src = readFileSync(file, 'utf8');
  return [...src.matchAll(/(?:import|export)[^'"]*?from\s+['"]([^'"]+)['"]|import\s+['"]([^'"]+)['"]/g)].map((m) => m[1] ?? m[2]);
};
const layerOf = (abs: string) => relative(join(root, 'src'), abs).split('/')[0];
const resolved = (file: string, spec: string) => (spec.startsWith('.') ? resolve(dirname(file), spec) : spec);

// allowed dependencies between src/* layers
const ALLOWED: Record<string, string[]> = {
  core: ['core'],
  data: ['core', 'data'],
  persistence: ['core', 'persistence'],
  render: ['core', 'render'],
  interaction: ['interaction', 'sdk'], // only the ResourceTracker type
  ui: ['ui'],
  sdk: ['core', 'data', 'persistence', 'render', 'interaction', 'ui', 'sdk'],
};

describe('architecture boundaries', () => {
  for (const f of files(join(root, 'src'))) {
    const layer = layerOf(f);
    it(`${relative(root, f)} respects layer rules`, () => {
      for (const spec of imports(f)) {
        if (!spec.startsWith('.')) {
          expect(spec.endsWith('.css') || false, `${spec}: src must not import packages`).toBe(true);
          continue;
        }
        const target = layerOf(resolved(f, spec));
        if (spec.endsWith('.css')) continue;
        expect(ALLOWED[layer] ?? [], `${layer} → ${target} (${spec})`).toContain(target);
      }
    });
  }

  it('core uses no DOM / network / storage / timers', () => {
    const banned = /(?<![.\w])(document|window|localStorage|sessionStorage|fetch|requestAnimationFrame|setTimeout|setInterval|HTMLElement|CanvasRenderingContext2D|WebSocket|EventSource)\b(?!\s*[:?]?\s*[:{])/;
    for (const f of files(join(root, 'src/core'))) {
      const code = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      expect(banned.test(code), relative(root, f)).toBe(false);
    }
  });

  it('playground uses Tide only through the public SDK entry', () => {
    for (const f of files(join(root, 'playground'))) {
      for (const spec of imports(f)) {
        if (spec.startsWith('.')) expect(resolved(f, spec), `${relative(root, f)} imports ${spec}`).toBe(join(root, 'src/sdk/index'));
      }
    }
  });

  it('API key never reaches browser code', () => {
    for (const f of files(join(root, 'src'))) expect(readFileSync(f, 'utf8')).not.toMatch(/TWELVE_DATA_API_KEY|apikey=/i);
  });
});
