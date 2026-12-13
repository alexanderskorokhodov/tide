/** Restricted Pine import: supported subset, rejection with diagnostics, semantic equivalence, safety. */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { importPineScript, parsePine, PINE_LIMITS } from '../../src/adapters/import-pine';
import { calculate } from '../../src/domain/indicators';
import type { OhlcBar } from '../../src/domain/indicators';
import { assertSeriesClose, readJson, readText } from './helpers';

const exp = readJson('fixtures/pine/expectations.json');

for (const c of exp.cases) {
  test(`pine fixture ${c.file} → ${c.status}`, () => {
    const r = importPineScript(readText(`fixtures/pine/${c.file}`));
    const codes = (sev: string) => r.report.diagnostics.filter((d) => d.severity === sev).map((d) => d.code);
    assert.equal(r.status, c.status, JSON.stringify(r.report.diagnostics));
    for (const code of c.errors ?? []) assert.ok(codes('error').includes(code), `missing ${code}; got ${codes('error')}`);
    for (const code of c.warnings ?? []) assert.ok(codes('warning').includes(code), `missing warning ${code}`);
    if (c.status === 'rejected') {
      assert.equal(r.value, null, 'a rejected script never yields specs');
      assert.ok(r.report.diagnostics.every((d) => d.severity !== 'error' || (d.line ?? 0) >= 1 || d.code === 'NOTHING_TO_IMPORT'), 'errors carry positions');
      return;
    }
    assert.ok(r.value);
    if (c.title) assert.equal(r.value.title, c.title);
    if (c.overlay !== undefined) assert.equal(r.value.overlay, c.overlay);
    assert.equal(r.value.plots.length, c.plots.length);
    c.plots.forEach((p: any, i: number) => {
      const got = r.value!.plots[i];
      assert.deepEqual({ ...got.spec.params }, p.params);
      assert.equal(got.spec.source, p.source);
      assert.equal(got.color, p.color);
      assert.equal(got.lineWidth, p.lineWidth);
      if (p.title) assert.equal(got.title, p.title);
    });
    for (const f of c.fidelities ?? []) assert.ok(r.report.mapped.some((m) => m.fidelity === f), `fidelity ${f}`);
  });
}

test('the example from the task maps to {type: EMA, period: 20, source: close}', () => {
  const r = importPineScript('//@version=6\nindicator("My EMA", overlay=true)\nplot(ta.ema(close, 20))\n');
  assert.equal(r.status, 'complete');
  const spec = r.value!.plots[0].spec;
  assert.deepEqual([spec.params.kind, (spec.params as any).period, spec.source], ['EMA', 20, 'close']);
});

test('semantic check: imported ta.ema reproduces the documented pine_ema recursion on the native engine', () => {
  // Independent re-statement of the reference pseudo-code: sum := na(sum[1]) ? src : alpha*src + (1-alpha)*nz(sum[1]).
  const xs = [10, 11, 13, 12, 15, 18, 17, 16, 19, 21, 20, 22];
  const L = 4;
  const alpha = 2 / (L + 1);
  const ref: number[] = [];
  xs.forEach((x, i) => ref.push(i === 0 ? x : alpha * x + (1 - alpha) * ref[i - 1]));
  const r = importPineScript(`//@version=6\nindicator("x")\nplot(ta.ema(close, ${L}))`);
  const bars: OhlcBar[] = xs.map((c, t) => ({ t, o: c, h: c, l: c, c }));
  const out = calculate(r.value!.plots[0].spec, bars);
  assert.ok(out.ok);
  assertSeriesClose(out.value.series[0].values, ref, { absolute: 1e-12, relative: 1e-12 }, 'pine_ema');
});

test('semantic check: imported ta.ema is NOT Tide\'s default EMA (seed differs) and the report says so', () => {
  const r = importPineScript('//@version=6\nindicator("x")\nplot(ta.ema(close, 3))');
  assert.equal((r.value!.plots[0].spec.params as any).seed, 'first');
  assert.ok(r.report.semanticNotes.some((n) => n.includes("seed='first'") && n.includes("seed='sma'")));
  assert.ok(r.report.mapped.some((m) => m.external.startsWith('ta.ema') && m.fidelity === 'equivalent'));
  const bars: OhlcBar[] = [10, 20, 30, 40].map((c, t) => ({ t, o: c, h: c, l: c, c }));
  const imported = calculate(r.value!.plots[0].spec, bars);
  assert.ok(imported.ok);
  assert.deepEqual(imported.value.series[0].values, [10, 15, 22.5, 31.25]);
});

test('semantic check: imported ta.sma equals the textbook mean (pine_sma reference)', () => {
  const r = importPineScript('//@version=6\nindicator("x")\nplot(ta.sma(hl2, 3))');
  assert.equal(r.status, 'complete');
  assert.ok(r.report.mapped.some((m) => m.external === 'ta.sma(hl2, 3)' && m.fidelity === 'exact'));
  const bars: OhlcBar[] = [[2, 1], [4, 2], [6, 3], [8, 4]].map(([h, l], t) => ({ t, o: l, h, l, c: l }));
  const out = calculate(r.value!.plots[0].spec, bars);
  assert.ok(out.ok);
  assert.deepEqual(out.value.series[0].values, [null, null, 3, 4.5]);
});

test('semantic check: imported ta.rsi reproduces the documented pine_rsi / pine_rma reference, incl. degenerate windows', () => {
  // Independent re-statement of the reference: u = max(x - x[1], 0), d = max(x[1] - x, 0),
  // rma: sum := na(sum[1]) ? sma(src, len) : alpha*src + (1-alpha)*sum, alpha = 1/len; na ignored;
  // rsi = 100 - 100 / (1 + rma(u)/rma(d)) with IEEE division (u/0 → 100, 0/0 → undefined).
  const xs = [14, 14, 14, 14, 15, 16, 16, 15, 17, 13, 15, 12, 16, 16, 11, 18, 18, 19, 17, 18];
  const L = 3;
  const ref: (number | null)[] = [];
  let ru: number | null = null;
  let rd: number | null = null;
  const us: number[] = [];
  const ds: number[] = [];
  xs.forEach((x, i) => {
    if (i === 0) return ref.push(null); // x[1] is na → u, d are na and ignored
    const u = Math.max(x - xs[i - 1], 0);
    const d = Math.max(xs[i - 1] - x, 0);
    if (ru === null) {
      us.push(u);
      ds.push(d);
      if (us.length === L) {
        ru = us.reduce((a, b) => a + b) / L;
        rd = ds.reduce((a, b) => a + b) / L;
      }
    } else {
      ru = u / L + (1 - 1 / L) * ru;
      rd = d / L + (1 - 1 / L) * rd!;
    }
    if (ru === null) return ref.push(null);
    const v = 100 - 100 / (1 + ru / rd!);
    ref.push(Number.isNaN(v) ? null : v);
  });
  assert.equal(ref[3], null, 'first window without movement → 0/0 → no value');
  assert.equal(ref[4], 100, 'only gains so far → division by zero → +inf → 100');
  const r = importPineScript(readText('fixtures/pine/rsi-basic.pine').replace('input.int(14', `input.int(${L}`));
  assert.equal(r.status, 'complete');
  assert.ok(r.report.mapped.some((m) => m.external.startsWith('ta.rsi') && m.fidelity === 'equivalent'));
  assert.ok(r.report.semanticNotes.some((n) => n.includes("flat='unavailable'")));
  const bars: OhlcBar[] = xs.map((c, t) => ({ t, o: c, h: c, l: c, c }));
  const out = calculate(r.value!.plots[0].spec, bars);
  assert.ok(out.ok);
  assert.equal(out.value.placement, 'separate');
  const mine = out.value.series[0].values;
  assert.equal(mine.length, ref.length);
  mine.forEach((v, i) => {
    if (ref[i] === null) assert.equal(v, null, `bar ${i}`);
    else assert.ok(v !== null && Math.abs(v - ref[i]!) <= 1e-12 * Math.max(1, Math.abs(ref[i]!)), `bar ${i}: ${v} vs ${ref[i]}`);
  });
});

test('safety: no eval/Function/code generation in the importer sources', () => {
  for (const f of ['lexer.ts', 'parser.ts', 'mapper.ts', 'index.ts']) {
    const src = readText(`src/adapters/import-pine/${f}`);
    assert.doesNotMatch(src, /\beval\s*\(|new\s+Function\s*\(|\bFunction\s*\(|\bimport\(/, f);
  }
});

test('safety: hostile inputs are rejected quickly and never throw', () => {
  const cases = [
    '',
    'x'.repeat(PINE_LIMITS.maxChars + 1),
    '//@version=6\nindicator("a")\n' + 'plot(ta.sma(close, 5))\n'.repeat(500),
    '//@version=6\nindicator("a")\nplot(' + '('.repeat(5000) + 'close' + ')'.repeat(5000) + ')',
    '//@version=6\nindicator("a")\nplot(ta.sma(close, 5)) // ' + '\u0000',
    '//@version=6\nindicator("\\x41")\n',
    '//@version=6\nindicator("a")\nplot(ta.sma(close, 99999999999999999999))',
    '//@version=6\nindicator("a")\n__proto__ = 5\nplot(ta.sma(close, __proto__))',
    '//@version=6\nindicator("a")\nconstructor = ta.sma(close, 5)\nplot(constructor)',
    '\u202e//@version=6',
  ];
  for (const src of cases) {
    const t0 = performance.now();
    const r = importPineScript(src);
    assert.ok(performance.now() - t0 < 200, 'bounded time');
    if (r.status !== 'rejected') assert.ok(r.value!.plots.every((p) => p.spec.params.kind === 'SMA' || p.spec.params.kind === 'EMA'));
  }
  assert.equal(({} as any).polluted, undefined);
  assert.equal(importPineScript('x'.repeat(PINE_LIMITS.maxChars + 1)).report.diagnostics[0].code, 'SCRIPT_TOO_LARGE');
});

test('prototype-named variables are plain bindings, not object lookups', () => {
  const r = importPineScript('//@version=6\nindicator("a")\nconstructor = ta.sma(close, 5)\nplot(constructor)');
  assert.equal(r.status, 'complete');
  assert.equal(r.value!.plots[0].spec.params.kind, 'SMA');
  const r2 = importPineScript('//@version=6\nindicator("a")\nplot(ta.sma(close, toString))');
  assert.equal(r2.status, 'rejected');
  assert.ok(r2.report.diagnostics.some((d) => d.code === 'UNDEFINED_NAME'));
});

test('parser exposes a data-only AST with positions', () => {
  const p = parsePine('//@version=6\nindicator("A", overlay=true)\nlen = 14\nplot(ta.sma(close, len), color=color.red)\n');
  assert.equal(p.program.version, 6);
  assert.equal(p.program.statements.length, 3);
  const s = p.program.statements[2];
  assert.equal(s.type, 'expr');
  assert.equal((s as any).expr.callee, 'plot');
  assert.equal((s as any).expr.args[1].name, 'color');
  assert.equal(s.line, 4);
  assert.doesNotThrow(() => JSON.stringify(p.program));
});
