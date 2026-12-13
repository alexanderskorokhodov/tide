/** domain/charting: manual price scale (axis drag / wheel), pure range arithmetic. */
import { describe, expect, it } from 'vitest';
import { panPriceRange, zoomPriceRange } from '../src/core/charting';

describe('zoomPriceRange', () => {
  it('stretches and compresses around the pivot, which keeps its relative position', () => {
    const r = { min: 100, max: 200 };
    const s = zoomPriceRange(r, 2, 150);
    expect(s).toEqual({ min: 125, max: 175 });
    const c = zoomPriceRange(r, 0.5, 100);
    expect(c.min).toBeCloseTo(100);
    expect(c.max).toBeCloseTo(300);
    const off = zoomPriceRange(r, 2, 180); // pivot at 80 % of the span stays at 80 %
    expect((180 - off.min) / (off.max - off.min)).toBeCloseTo(0.8);
  });

  it('is invertible: stretch then compress by the same factor returns the range', () => {
    const r = { min: 312.5, max: 361.2 };
    const back = zoomPriceRange(zoomPriceRange(r, 1.7, 340), 1 / 1.7, 340);
    expect(back.min).toBeCloseTo(r.min, 9);
    expect(back.max).toBeCloseTo(r.max, 9);
  });

  it('never collapses to a zero span and ignores invalid factors', () => {
    const tiny = zoomPriceRange({ min: 99, max: 101 }, 1e12, 100);
    expect(tiny.max - tiny.min).toBeGreaterThan(0);
    expect(zoomPriceRange({ min: 1, max: 2 }, 0, 1.5)).toEqual({ min: 1, max: 2 });
    expect(zoomPriceRange({ min: 1, max: 2 }, Number.NaN, 1.5)).toEqual({ min: 1, max: 2 });
  });

  it('clamps a pivot outside the range to its edge; NaN pivot = centre', () => {
    expect(zoomPriceRange({ min: 0, max: 10 }, 2, 50)).toEqual({ min: 5, max: 10 });
    expect(zoomPriceRange({ min: 0, max: 10 }, 2, Number.NaN)).toEqual({ min: 2.5, max: 7.5 });
  });
});

describe('panPriceRange', () => {
  it('shifts both edges by the same amount', () => {
    expect(panPriceRange({ min: 10, max: 20 }, 2.5)).toEqual({ min: 12.5, max: 22.5 });
    expect(panPriceRange({ min: 10, max: 20 }, Number.POSITIVE_INFINITY)).toEqual({ min: 10, max: 20 });
  });
});
