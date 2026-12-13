/** Direction D: documented Advanced Charts overrides → ChartProfile, on synthetic configurations only. */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { TV_MAPPING_TABLE, importTradingViewOverrides } from '../../src/adapters/import-tv';
import { exportProfile, parseProfileText } from '../../src/domain/appearance';
import { readJson, readText } from './helpers';

const get = (o: any, path: string) => path.split('.').reduce((v, k) => v?.[k], o);
const exp = readJson('fixtures/tradingview-synthetic/expectations.json');

for (const c of exp.cases) {
  test(`synthetic ${c.file} → ${c.status}`, () => {
    const r = importTradingViewOverrides(readText(`fixtures/tradingview-synthetic/${c.file}`), { provenance: 'synthetic test fixture' });
    assert.equal(r.status, c.status, JSON.stringify(r.report, null, 1));
    for (const code of c.errors ?? []) assert.ok(r.report.diagnostics.some((d) => d.code === code), code);
    if (c.status === 'rejected') return assert.equal(r.value, null);
    for (const [p, v] of Object.entries(c.check ?? {})) assert.deepEqual(get(r.value, p), v, p);
    const unsupported = r.report.unsupported.map((u) => u.external);
    for (const u of c.unsupported ?? []) assert.ok(unsupported.includes(u), `expected unsupported ${u}; got ${unsupported}`);
    for (const a of c.approximate ?? []) assert.ok(r.report.mapped.some((m) => m.external === a && m.fidelity === 'approximate'), `expected approximate ${a}`);
    // The result is a normal, valid Tide profile (round-trips through the native format).
    const back = parseProfileText(exportProfile(r.value!), { strict: true });
    assert.ok(back.ok);
    assert.ok(r.report.semanticNotes.some((n) => n.includes('synthetic')));
  });
}

test('a lossy mapping is never reported as complete', () => {
  const r = importTradingViewOverrides(JSON.stringify({ overrides: { 'mainSeriesProperties.style': 9 } }), { provenance: 'synthetic' });
  assert.equal(r.status, 'partial');
});

test('mapping table documents every handled key with fidelity and loss', () => {
  assert.ok(TV_MAPPING_TABLE.length >= 25);
  for (const row of TV_MAPPING_TABLE) {
    assert.ok(row.key && row.target && row.rule && row.loss, row.key);
    assert.ok(['exact', 'approximate', 'unsupported'].includes(row.fidelity));
  }
});

test('malformed and oversized inputs are rejected without throwing', () => {
  for (const t of ['{', '[]', '"x"', 'null', JSON.stringify({ theme: 'sepia' }), 'x'.repeat(70_000)]) {
    assert.equal(importTradingViewOverrides(t, { provenance: 't' }).status, 'rejected', t.slice(0, 20));
  }
  assert.equal(({} as any).polluted, undefined);
});
