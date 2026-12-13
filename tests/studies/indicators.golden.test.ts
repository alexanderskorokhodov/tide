/** Golden vectors produced by the independent Python oracle (fixtures/golden/indicators.json). */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { IndicatorComputation, calculate, parseSpec } from '../../src/domain/indicators';
import type { OhlcBar } from '../../src/domain/indicators';
import { assertSeriesClose, readJson } from './helpers';

const golden = readJson('fixtures/golden/indicators.json');

for (const c of golden.cases) {
  test(`golden ${c.id}: ${c.description}`, () => {
    const spec = parseSpec(c.spec);
    assert.ok(spec.ok, JSON.stringify(!spec.ok && spec.error));
    const r = calculate(spec.value, c.bars as OhlcBar[]);
    assert.ok(r.ok);
    assert.deepEqual(r.value.times, c.bars.map((b: OhlcBar) => b.t));
    for (const s of r.value.series) assertSeriesClose(s.values, c.expected[s.id], golden.tolerance, `${c.id}.${s.id}`);
  });

  test(`golden ${c.id}: bar-by-bar appendBar is bit-identical to batch`, () => {
    const spec = parseSpec(c.spec);
    assert.ok(spec.ok);
    const batch = calculate(spec.value, c.bars);
    const stream = new IndicatorComputation(spec.value, { checkpointInterval: 16 });
    for (const b of c.bars) assert.ok(stream.appendBar(b).ok);
    assert.ok(batch.ok);
    assert.deepEqual(stream.result().series, batch.value.series);
  });
}
