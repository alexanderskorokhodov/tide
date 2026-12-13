/**
 * Golden vectors for the pure market update classifier (docs/architecture/golden/update-classifier.json).
 * Each step: classify against the current read model (pure), then apply through SeriesStore and
 * check that the store applied exactly that decision. Expectations come from the JSON as-is.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ianaZone } from '../src/platform/zone';
import { SessionCalendar, SeriesStore, classifyBar, classifyObservation, findGaps, type CalendarSpec, type OrderingPolicy } from '../src/core/market-data';
import type { Bar, Interval } from '../src/core/shared';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const g: any = JSON.parse(readFileSync(resolve(__dirname, '../docs/architecture/golden/update-classifier.json'), 'utf8'));
const spec = g.calendar as CalendarSpec;
const cal = new SessionCalendar(spec, ianaZone(spec.timezone));
const interval = g.interval as Interval;

describe('golden: market update classifier', () => {
  for (const k of g.cases) {
    it(`${k.id} ${k.title}`, () => {
      const s = new SeriesStore('X', interval, k.ordering as OrderingPolicy);
      k.steps.forEach((st: { observation?: { price: number; time: number }; bar?: Bar; official?: boolean; expect: Record<string, unknown> }, n: number) => {
        const before = s.bars.map((b) => ({ ...b }));
        const d = st.observation
          ? classifyObservation(s, { symbol: 'X', ...st.observation }, interval, cal, s.ordering)
          : classifyBar(s, st.bar!, st.official ?? true);
        expect(d, `step ${n + 1}`).toMatchObject(st.expect);
        // classification is pure: the read model is untouched
        expect(s.bars).toEqual(before);
        const counted = s.outcomes[d.outcome];
        if (st.observation) s.applyObservation({ symbol: 'X', ...st.observation }, cal);
        else s.mergeHistory([st.bar!], st.official ?? true);
        expect(s.outcomes[d.outcome], `step ${n + 1} applied as classified`).toBe(counted + 1);
        if (d.outcome === 'duplicate' || d.outcome === 'reconcile' || d.outcome === 'reject') expect(s.bars, `step ${n + 1} no-op`).toEqual(before);
      });
      const norm = (b: Bar) => (b.provisional ? b : { t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
      expect(s.bars.map(norm)).toEqual(k.expectBars);
    });
  }

  it('never fabricates observations: a stream gap stays a gap in the bars and in findGaps', () => {
    const k = g.cases[0];
    const s = new SeriesStore('X', interval);
    for (const st of k.steps) s.applyObservation({ symbol: 'X', ...st.observation }, cal);
    expect(s.length).toBe(2);
    expect(s.bars.every((b) => b.v === null)).toBe(true);
    const gaps = findGaps(s.bars, interval, cal);
    expect(gaps).toMatchObject([{ from: 1796653860000, to: 1796653920000, count: 2 }]);
  });
});
