/**
 * test:architecture — spec §12.1, ADR-0008, docs/architecture/04-dependency-rules.md §3–4.
 *  1. The real code: 0 violations of docs/architecture/boundaries.json (no silent skips).
 *  2. Every negative fixture in tests/architecture/fixtures/violations/* must be caught with its
 *     expected ruleId — if the checker misses one, this suite fails.
 *  3. Without boundaries.json the checker refuses to run.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { check, formatViolations, loadBoundaries } from './checker';

const root = resolve(__dirname, '../..');
const boundariesPath = join(root, 'docs/architecture/boundaries.json');
const boundaries = loadBoundaries(boundariesPath);
const fixturesDir = join(__dirname, 'fixtures/violations');

describe('architecture gate · real code', () => {
  const r = check(root, boundaries);

  it('checks every source file of src/, server/ and playground/', () => {
    expect(r.files.length).toBeGreaterThan(20);
    expect(r.files.some((f) => f.startsWith('server/'))).toBe(true);
    expect(r.files.some((f) => f.startsWith('playground/'))).toBe(true);
    // all import forms are collected and resolved through the TypeScript resolver
    expect(r.edges.filter((e) => e.kind === 'internal').length).toBeGreaterThan(50);
  });

  it('has 0 violations of boundaries.json', () => {
    expect(r.violations, `\n${formatViolations(r.violations)}`).toEqual([]);
  });

  it('documented exceptions are all still needed (none stale)', () => {
    expect(r.unusedExceptions).toEqual([]);
  });

  it('the domain modules are mapped (present-layout mapping is not empty)', () => {
    for (const m of ['domain/shared', 'domain/market-data', 'domain/charting', 'domain/research']) {
      expect(r.files.filter((f) => r.moduleOf(f) === m).length, m).toBeGreaterThan(0);
    }
  });

  it('API key name never appears in browser code', () => {
    for (const f of r.files.filter((x) => !x.startsWith('server/'))) {
      expect(readFileSync(join(root, f), 'utf8'), f).not.toMatch(/TWELVE_DATA_API_KEY|apikey=/i);
    }
  });
});

describe('architecture gate · negative fixtures', () => {
  const cases = readdirSync(fixturesDir).filter((d) => existsSync(join(fixturesDir, d, 'expected.json')));

  it('the minimum set from 04-dependency-rules §4 is present', () => {
    for (const c of ['domain-imports-dom', 'domain-imports-adapter', 'research-imports-charting', 'deep-import', 'reexport-leak', 'dynamic-import-server', 'alias-import', 'cycle', 'playground-deep', 'domain-date-now']) {
      expect(cases).toContain(c);
    }
  });

  for (const c of cases) {
    const expected = JSON.parse(readFileSync(join(fixturesDir, c, 'expected.json'), 'utf8')) as { ruleId: string; why: string };
    it(`${c} → ${expected.ruleId} (${expected.why})`, () => {
      const r = check(join(fixturesDir, c), boundaries);
      const ids = r.violations.map((v) => v.ruleId);
      expect(ids, `checker missed ${expected.ruleId}; got:\n${formatViolations(r.violations) || '(none)'}`).toContain(expected.ruleId);
    });
  }
});

describe('architecture gate · configuration', () => {
  it('refuses to run without boundaries.json', () => {
    expect(() => loadBoundaries(join(root, 'docs/architecture/missing-boundaries.json'))).toThrow(/not found/);
  });

  it('refuses a boundaries file whose module has no allow row', () => {
    const broken = { ...boundaries, allow: { ...boundaries.allow } } as typeof boundaries;
    delete (broken.allow as Record<string, string[]>)['domain/shared'];
    const tmp = join(fixturesDir, '..', 'broken-boundaries.tmp.json');
    writeFileSync(tmp, JSON.stringify(broken));
    try {
      expect(() => loadBoundaries(tmp)).toThrow(/no allow row/);
    } finally {
      unlinkSync(tmp);
    }
  });
});
