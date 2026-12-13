import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/** Repository root of the Tide project. */
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** Language-neutral fixtures of the Indicators / Appearance / Compatibility contexts. */
const FIXTURES = join(ROOT, 'tests', 'fixtures', 'studies');

/** `fixtures/...` resolves under tests/fixtures/studies; anything else under the repository root. */
function resolveRel(rel: string): string {
  return rel.startsWith('fixtures/') ? join(FIXTURES, rel.slice('fixtures/'.length)) : join(ROOT, rel);
}

export function readJson<T = any>(rel: string): T {
  return JSON.parse(readFileSync(resolveRel(rel), 'utf8')) as T;
}

export function readText(rel: string): string {
  return readFileSync(resolveRel(rel), 'utf8');
}

export interface Tolerance { absolute: number; relative: number }

export function assertSeriesClose(actual: readonly (number | null)[], expected: readonly (number | null)[], tol: Tolerance, label: string): void {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i++) {
    const a = actual[i];
    const e = expected[i];
    if (e === null || a === null) {
      assert.equal(a, e, `${label}[${i}]: expected ${e}, got ${a}`);
      continue;
    }
    const bound = tol.absolute + tol.relative * Math.max(Math.abs(a), Math.abs(e));
    assert.ok(Math.abs(a - e) <= bound, `${label}[${i}]: expected ${e}, got ${a} (|diff|=${Math.abs(a - e)} > ${bound})`);
  }
}

/** Deterministic PRNG for property tests (mulberry32). */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}


/** In-memory ProfileTargetPort for tests (was adapters/memory in Tide Extensions). Records every applied profile. */
import type { ProfileTargetPort, TargetCapabilities } from '../../src/application/use-cases/appearance';
import type { ChartProfile } from '../../src/domain/appearance';
import { LAYER_KEYS, THEME_COLOR_KEYS } from '../../src/domain/appearance';
import { INDICATOR_KINDS } from '../../src/domain/indicators';

export const FULL_CAPABILITIES: TargetCapabilities = Object.freeze<TargetCapabilities>({
  name: 'reference target',
  themeModes: ['light', 'dark'],
  themeColors: THEME_COLOR_KEYS,
  gridStyles: ['solid', 'dashed', 'dotted'],
  gridVisibility: true,
  chartTypes: ['candles', 'bars', 'line', 'area'],
  candleStyleToggles: true,
  priceScaleModes: ['linear', 'log', 'percent'],
  priceScalePositions: ['left', 'right'],
  timeScale: ['rightOffsetBars', 'barSpacingPx', 'showSeconds', 'hourCycle'],
  layers: LAYER_KEYS,
  indicatorKinds: INDICATOR_KINDS,
});

export interface MemoryTarget extends ProfileTargetPort {
  readonly applied: ChartProfile[];
  /** Make the next apply() calls throw (simulates a host failure). */
  failNext(times?: number): void;
}

export function createMemoryTarget(capabilities: TargetCapabilities = FULL_CAPABILITIES): MemoryTarget {
  const applied: ChartProfile[] = [];
  let failures = 0;
  return {
    applied,
    capabilities: () => capabilities,
    apply(profile) {
      if (failures > 0) {
        failures--;
        throw new Error('simulated target failure');
      }
      applied.push(profile);
    },
    failNext(times = 1) {
      failures = times;
    },
  };
}
