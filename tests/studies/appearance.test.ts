/** ChartProfile: round-trip, validation of hostile input, migration, preview/apply/undo, host bridge. */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  defaultProfile, exportProfile, parseColor, parseProfileText, validateProfile, LIMITS,
} from '../../src/domain/appearance';
import { ProfileSession, targetGaps } from '../../src/application/use-cases/appearance';
import { createTideHostTarget, profileToTideCssVariables, tideHostCapabilities } from '../../src/sdk/appearanceTarget';
import { readJson, readText, createMemoryTarget } from './helpers';

const get = (o: any, path: string) => path.split('.').reduce((v, k) => (k === 'length' ? v.length : v?.[k]), o);

test('round-trip: export → import → export is byte-identical (light, dark, fixture)', () => {
  const fixture = parseProfileText(readText('fixtures/profiles/valid-dark-v2.json'));
  assert.ok(fixture.ok);
  for (const p of [defaultProfile('light'), defaultProfile('dark'), fixture.profile!]) {
    const text = exportProfile(p);
    const back = parseProfileText(text);
    assert.ok(back.ok, JSON.stringify(back.diagnostics));
    assert.deepEqual(back.profile, p);
    assert.equal(exportProfile(back.profile!), text);
    assert.deepEqual(back.diagnostics, []);
  }
});

const expectations = readJson('fixtures/profiles/expectations.json');
for (const c of expectations.cases) {
  test(`fixture ${c.file}${c.strict ? ' (strict)' : ''}: ok=${c.ok}`, () => {
    const r = parseProfileText(readText(`fixtures/profiles/${c.file}`), { strict: !!c.strict });
    const codes = (sev: string) => r.diagnostics.filter((d) => d.severity === sev).map((d) => d.code);
    assert.equal(r.ok, c.ok, JSON.stringify(r.diagnostics, null, 1));
    for (const code of c.errors ?? []) assert.ok(codes('error').includes(code), `missing error ${code}: ${codes('error')}`);
    if (c.ok) assert.deepEqual(codes('error'), []);
    for (const code of c.warnings ?? []) assert.ok(codes('warning').includes(code), `missing warning ${code}`);
    for (const code of c.infos ?? []) assert.ok(codes('info').includes(code), `missing info ${code}`);
    if (c.ignoredPaths) assert.deepEqual([...r.ignoredPaths].sort(), [...c.ignoredPaths].sort());
    if (c.migratedFrom !== undefined) assert.equal(r.migratedFrom, c.migratedFrom);
    for (const [path, value] of Object.entries(c.check ?? {})) assert.deepEqual(get(r.profile, path), value, path);
    if (!c.ok) assert.equal(r.profile, null, 'rejected input never yields a partially applied profile');
  });
}

test('no prototype pollution after importing hostile keys', () => {
  parseProfileText(readText('fixtures/profiles/proto-pollution.json'));
  validateProfile(JSON.parse('{"format":"tide.chart-profile","schemaVersion":2,"__proto__":{"polluted":1}}'));
  assert.equal(({} as any).polluted, undefined);
  assert.equal((Object.prototype as any).polluted, undefined);
});

test('size, depth, node and array limits', () => {
  const big = JSON.stringify({ format: 'tide.chart-profile', schemaVersion: 2, name: 'x', pad: 'y'.repeat(LIMITS.maxBytes) });
  assert.equal(parseProfileText(big).diagnostics[0].code, 'TOO_LARGE');
  let deep: any = {};
  const root = { format: 'tide.chart-profile', schemaVersion: 2, theme: deep };
  for (let i = 0; i < 50; i++) deep = deep.x = {};
  assert.ok(validateProfile(root).diagnostics.some((d) => d.code === 'TOO_DEEP'));
  const wide = { format: 'tide.chart-profile', schemaVersion: 2, extra: Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, i])) };
  assert.ok(validateProfile(wide).diagnostics.some((d) => d.code === 'TOO_MANY_NODES'));
  const arr = { format: 'tide.chart-profile', schemaVersion: 2, indicators: Array.from({ length: 100 }, () => ({})) };
  assert.ok(validateProfile(arr).diagnostics.some((d) => d.code === 'ARRAY_TOO_LONG'));
  // non-JSON-ish inputs never throw
  for (const v of [null, 1, 'x', [], undefined, () => 1]) assert.equal(validateProfile(v).ok, false);
  assert.equal(parseProfileText('').ok, false);
});

test('parseColor accepts only explicit color literals and canonicalizes them', () => {
  assert.equal(parseColor('#ABC'), '#aabbcc');
  assert.equal(parseColor('#aabbccff'), '#aabbcc');
  assert.equal(parseColor('rgba(255, 0, 16, 0.5)'), '#ff001080');
  assert.equal(parseColor('rgb(1,2,3)'), '#010203');
  for (const bad of ['red', 'url(x)', 'var(--a)', '#12345', 'rgb(256,0,0)', 'rgba(1,2,3,2)', '#fff; x', '', 12]) assert.equal(parseColor(bad), null, String(bad));
});

test('preview shows a diff and does not touch the target; apply is atomic; undo restores', () => {
  const target = createMemoryTarget();
  const s = ProfileSession.create(target, defaultProfile('light'));
  assert.equal(target.applied.length, 1);
  const pv = s.preview(readText('fixtures/profiles/valid-dark-v2.json'));
  assert.ok(pv.canApply);
  assert.equal(target.applied.length, 1, 'preview has no side effects');
  assert.ok(pv.changes.some((c) => c.path === '$.theme.mode' && c.after === 'dark'));
  assert.ok(pv.changes.some((c) => c.path === '$.indicators[id=ema20]' && c.kind === 'added'));
  const r = s.apply(pv);
  assert.ok(r.ok);
  assert.equal(s.current().theme.mode, 'dark');
  assert.equal(s.current().version.revision, 4);
  assert.equal(target.applied.length, 2);
  const u = s.undo();
  assert.ok(u.ok);
  assert.deepEqual(s.current(), defaultProfile('light'));
  assert.equal(s.undo().ok, false);
});

test('apply refuses invalid and stale previews', () => {
  const s = ProfileSession.create(createMemoryTarget());
  const bad = s.preview('{"format":"tide.chart-profile","schemaVersion":2,"theme":{"mode":"neon"}}');
  assert.equal(bad.canApply, false);
  const r1 = s.apply(bad);
  assert.ok(!r1.ok && r1.code === 'INVALID_PROFILE');
  const a = s.preview(exportProfile(defaultProfile('dark')));
  const b = s.preview(exportProfile(defaultProfile('light')));
  assert.ok(s.apply(a).ok);
  const r2 = s.apply(b);
  assert.ok(!r2.ok && r2.code === 'STALE_PREVIEW');
});

test('target failure rolls back to the previous profile (compensating apply)', () => {
  const target = createMemoryTarget();
  const s = ProfileSession.create(target, defaultProfile('light'));
  const pv = s.preview(exportProfile(defaultProfile('dark')));
  target.failNext(1);
  const r = s.apply(pv);
  assert.ok(!r.ok && r.code === 'TARGET_FAILED' && r.rolledBack);
  assert.equal(s.current().theme.mode, 'light');
  assert.equal(target.applied[target.applied.length - 1].theme.mode, 'light');
  assert.equal(s.canUndo(), false);
});

test('undo history is bounded', () => {
  const s = ProfileSession.create(createMemoryTarget(), defaultProfile('light'), { historyLimit: 3 });
  for (let i = 0; i < 10; i++) assert.ok(s.apply(s.preview({ ...JSON.parse(exportProfile(defaultProfile(i % 2 ? 'light' : 'dark'))), name: `p${i}` })).ok);
  let n = 0;
  while (s.undo().ok) n++;
  assert.equal(n, 3);
});

test('Tide SDK bridge: maps colors to --tide-* tokens and reports what Tide v0.1 cannot render', () => {
  const p = parseProfileText(readText('fixtures/profiles/valid-dark-v2.json')).profile!;
  const vars = profileToTideCssVariables(p);
  assert.equal(vars['--tide-surface'], '#0e1116');
  assert.equal(vars['--tide-up'], '#2fbf71');
  assert.equal(vars['--tide-grid'], '#ffffff14');
  const calls: string[] = [];
  const target = createTideHostTarget({ writeCssVariables: (v, mode) => calls.push(`css:${mode}:${Object.keys(v).length}`), setChartType: (t) => calls.push(`type:${t}`) });
  target.apply(p);
  assert.deepEqual(calls, ['css:dark:9', 'type:candles']);
  const gaps = targetGaps(p, tideHostCapabilities({ writeCssVariables: () => {}, setChartType: () => {} }));
  const paths = gaps.map((g) => g.path);
  for (const expected of ['$.priceScale.mode', '$.theme.grid.vertical.style', '$.theme.grid.vertical.visible', '$.chart.candleStyle', '$.indicators[0]', '$.timeScale']) {
    assert.ok(paths.includes(expected), `expected gap ${expected}; got ${paths}`);
  }
});

test('profile never contains market data or credentials after a session export', () => {
  const s = ProfileSession.create(createMemoryTarget());
  s.apply(s.preview(readText('fixtures/profiles/valid-dark-v2.json')));
  const text = s.export();
  assert.doesNotMatch(text, /api.?key|token|password|"bars"\s*:|"candles"\s*:/i);
});

test('prototype-named keys in nested objects never resolve to Object.prototype members', () => {
  const v1 = { format: 'tide.chart-profile', schemaVersion: 1, theme: 'dark', colors: { toString: '#fff', hasOwnProperty: '#000', valueOf: '#111' } };
  const r = validateProfile(v1);
  assert.ok(r.ok);
  assert.ok(r.ignoredPaths.includes('$.colors.toString'));
  const v2 = { format: 'tide.chart-profile', schemaVersion: 2, theme: { mode: 'dark', colors: { toString: '#fff' } }, indicators: [{ id: 'x', spec: { params: { kind: 'toString' } } }] };
  const r2 = validateProfile(v2);
  assert.ok(r2.ok);
  assert.ok(r2.diagnostics.some((d) => d.code === 'UNSUPPORTED_INDICATOR'));
});
