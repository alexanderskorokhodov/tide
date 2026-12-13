// Loaded candles are held once: the shared history cache and the chart's series store keep the
// same Bar objects (arrays of references), and an update replaces a bar instead of mutating it.
import { describe, expect, it } from 'vitest';
import { HistoryCache, DEFAULT_CACHE_LIMITS, DEFAULT_FRESHNESS } from '../src/application/runtime/historyCache';
import { SeriesStore } from '../src/core/series';
import type { Bar } from '../src/core/shared';

const day = (i: number): number => 20260101 + i; // date keys; order is all that matters here
const bars = (from: number, n: number): Bar[] =>
  Array.from({ length: n }, (_, k) => ({ t: day(from + k), o: 10 + k, h: 11 + k, l: 9 + k, c: 10.5 + k, v: 1000 }));

describe('memory reuse of loaded candles', () => {
  it('a series shown from the cache shares the cached Bar objects', () => {
    const cache = new HistoryCache(DEFAULT_CACHE_LIMITS, DEFAULT_FRESHNESS);
    const page = bars(10, 5);
    cache.put('AAPL', '1day', { bars: page, earliestReached: false, fetchedAt: 0 });
    const hit = cache.get('AAPL', '1day', 0)!;
    expect(hit.entry.bars[0]).toBe(page[0]);
    const st = new SeriesStore('AAPL', '1day');
    st.mergeHistory(hit.entry.bars, true);
    expect(st.bars.every((b, i) => b === hit.entry.bars[i])).toBe(true);
  });

  it('an older page is prepended by reference; the store writes back without copying', () => {
    const cache = new HistoryCache(DEFAULT_CACHE_LIMITS, DEFAULT_FRESHNESS);
    const st = new SeriesStore('AAPL', '1day');
    const recent = bars(10, 5);
    const older = bars(0, 10);
    st.mergeHistory(recent, true);
    const m = st.mergeHistory(older, true);
    expect(m.prepended).toBe(10);
    expect(st.bars[0]).toBe(older[0]);
    expect(st.bars[10]).toBe(recent[0]);
    cache.put('AAPL', '1day', { bars: st.bars, earliestReached: true });
    expect(cache.get('AAPL', '1day', 0)!.entry.bars[3]).toBe(older[3]);
  });

  it('a corrected bar replaces the object: the cached copy is never mutated', () => {
    const cache = new HistoryCache(DEFAULT_CACHE_LIMITS, DEFAULT_FRESHNESS);
    const page = bars(0, 3);
    cache.put('AAPL', '1day', { bars: page, earliestReached: true });
    const st = new SeriesStore('AAPL', '1day');
    st.mergeHistory(cache.get('AAPL', '1day', 0)!.entry.bars, true);
    st.mergeHistory([{ ...page[2], c: 99, h: 99 }], true);
    expect(st.bars[2].c).toBe(99);
    expect(cache.get('AAPL', '1day', 0)!.entry.bars[2].c).toBe(12.5);
    expect(page[2].c).toBe(12.5);
  });

  it('input that arrives unsorted is still ordered (the ascending check is only a shortcut)', () => {
    const st = new SeriesStore('AAPL', '1day');
    const b = bars(0, 4);
    st.mergeHistory([b[2], b[0], b[3], b[1]], true);
    expect(st.bars.map((x) => x.t)).toEqual(b.map((x) => x.t));
  });
});
