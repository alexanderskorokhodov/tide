/**
 * Data runtime (bounded cache, stale-while-revalidate metadata, coalescing / cancelling loader)
 * and the Renderer Contract (per-layer invalidation, renderer selection). Headless: provider
 * stub, no network, no DOM.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_FRESHNESS, HistoryCache, continuousWith } from '../src/application/runtime/historyCache';
import { HistoryLoader } from '../src/application/runtime/historyLoader';
import { DataError, type DataSource, type HistoryRequest, type HistoryResponse } from '../src/data/source';
import { CAUSE_LAYERS, LayerInvalidator, geometryKey, selectRenderer, type GeometryInput } from '../src/view/renderer';
import type { Bar } from '../src/core/shared';

const bar = (t: number, c = 100, provisional = false): Bar => ({ t, o: c, h: c, l: c, c, v: 1, ...(provisional ? { provisional: true } : {}) });
const bars = (n: number, from = 0) => Array.from({ length: n }, (_, i) => bar((from + i) * 60_000));

describe('HistoryCache: bounded, official-only, stale-while-revalidate metadata', () => {
  it('never caches provisional bars and reports freshness by interval policy', () => {
    const c = new HistoryCache(undefined, { ...DEFAULT_FRESHNESS, '1min': 1000 });
    c.put('A', '1min', { bars: [...bars(3), bar(3 * 60_000, 101, true)], earliestReached: false, fetchedAt: 10_000, asOf: 10_000 });
    expect(c.get('A', '1min', 10_500)).toMatchObject({ fresh: true, entry: { bars: { length: 3 } } });
    expect(c.get('A', '1min', 11_001)?.fresh).toBe(false);
    expect(c.get('B', '1min', 0)).toBeNull();
    expect(c.stats()).toMatchObject({ hits: 1, staleHits: 1, misses: 1 });
  });

  it('a write without fetchedAt keeps the old confirmation time (local merges do not refresh data)', () => {
    const c = new HistoryCache();
    c.put('A', '1day', { bars: bars(2), earliestReached: false, fetchedAt: 5, asOf: 5 });
    c.put('A', '1day', { bars: bars(4), earliestReached: true });
    expect(c.get('A', '1day', 6)?.entry).toMatchObject({ fetchedAt: 5, asOf: 5, earliestReached: true });
  });

  it('is bounded: newest bars per series, LRU eviction by series count and total bars', () => {
    const c = new HistoryCache({ maxSeries: 2, maxBarsPerSeries: 5, maxBars: 8 });
    c.put('A', '1min', { bars: bars(10), earliestReached: true, fetchedAt: 1 });
    const a = c.get('A', '1min', 1)!.entry;
    expect(a.bars.length).toBe(5);
    expect(a.bars[0].t).toBe(5 * 60_000); // newest kept
    expect(a.earliestReached).toBe(false); // trimmed → no longer the start of history
    c.put('B', '1min', { bars: bars(3), earliestReached: true, fetchedAt: 1 });
    c.put('C', '1min', { bars: bars(3), earliestReached: true, fetchedAt: 1 });
    // A was least recently used → evicted (series cap 2, bar cap 8)
    expect(c.get('A', '1min', 1)).toBeNull();
    expect(c.stats()).toMatchObject({ series: 2, bars: 6, evictions: 1 });
  });

  it('a latest page that does not reach the cached tail is not continuous (cache dropped, not gap-filled)', () => {
    expect(continuousWith(bars(5), bars(5, 4))).toBe(true);
    expect(continuousWith(bars(5), bars(5, 7))).toBe(false);
  });
});

class StubSource {
  calls: { req: HistoryRequest; signal: AbortSignal; resolve: (r: HistoryResponse) => void; reject: (e: unknown) => void }[] = [];
  loadHistory(req: HistoryRequest, signal: AbortSignal): Promise<HistoryResponse> {
    return new Promise((resolve, reject) => {
      this.calls.push({ req, signal, resolve, reject });
      signal.addEventListener('abort', () => reject(new DataError('aborted', 'aborted')));
    });
  }
}
const resp = (n: number): HistoryResponse => ({ bars: bars(n), earliestReached: false, fetchedAt: 1, asOf: 1, provenance: 'host' });
const req = (symbol: string, endBefore?: number): HistoryRequest => ({ symbol, interval: '1min', limit: 10, endBefore });
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('HistoryLoader: coalescing, consumer-counted cancellation, bounded concurrency', () => {
  it('identical requests share one upstream call', async () => {
    const src = new StubSource();
    const l = new HistoryLoader(src as unknown as DataSource, 4);
    const a = l.load(req('A'), new AbortController().signal);
    const b = l.load(req('A'), new AbortController().signal);
    expect(src.calls.length).toBe(1);
    src.calls[0].resolve(resp(3));
    expect((await a).bars.length).toBe(3);
    expect((await b).bars.length).toBe(3);
    expect(l.stats()).toMatchObject({ started: 1, coalesced: 1, inFlight: 0 });
  });

  it('aborts upstream only when every consumer aborted', async () => {
    const src = new StubSource();
    const l = new HistoryLoader(src as unknown as DataSource, 4);
    const c1 = new AbortController();
    const c2 = new AbortController();
    const a = l.load(req('A'), c1.signal);
    const b = l.load(req('A'), c2.signal);
    c1.abort();
    await expect(a).rejects.toMatchObject({ kind: 'aborted' });
    expect(src.calls[0].signal.aborted).toBe(false); // the other widget still waits
    src.calls[0].resolve(resp(2));
    expect((await b).bars.length).toBe(2);

    const c3 = new AbortController();
    const c = l.load(req('B'), c3.signal);
    c3.abort();
    await expect(c).rejects.toMatchObject({ kind: 'aborted' });
    expect(src.calls[1].signal.aborted).toBe(true);
  });

  it('bounds concurrency and drops queued work whose consumers left', async () => {
    const src = new StubSource();
    const l = new HistoryLoader(src as unknown as DataSource, 2);
    const ctl = [0, 1, 2, 3].map(() => new AbortController());
    const ps = ['A', 'B', 'C', 'D'].map((s, i) => l.load(req(s), ctl[i].signal));
    expect(src.calls.length).toBe(2);
    expect(l.stats().queued).toBe(2);
    ctl[2].abort(); // C never starts
    await expect(ps[2]).rejects.toMatchObject({ kind: 'aborted' });
    src.calls[0].resolve(resp(1));
    await ps[0];
    await flush();
    expect(src.calls.map((c) => c.req.symbol)).toEqual(['A', 'B', 'D']);
    src.calls[1].resolve(resp(1));
    src.calls[2].resolve(resp(1));
    await Promise.all([ps[1], ps[3]]);
    await flush();
    expect(l.stats()).toMatchObject({ inFlight: 0, queued: 0 });
  });

  it('an already-aborted signal never reaches the source', async () => {
    const src = new StubSource();
    const l = new HistoryLoader(src as unknown as DataSource);
    const c = new AbortController();
    c.abort();
    await expect(l.load(req('A'), c.signal)).rejects.toMatchObject({ kind: 'aborted' });
    expect(src.calls.length).toBe(0);
  });
});

describe('Renderer Contract: per-layer invalidation and renderer selection', () => {
  it('a pointer move dirties only the crosshair; a live tick never the crosshair; nothing pending at rest', () => {
    const inv = new LayerInvalidator();
    expect(inv.pending).toBe(false);
    inv.mark('pointer');
    expect([...inv.take().layers]).toEqual(['crosshair']);
    inv.mark('tail');
    const t = inv.take();
    expect([...t.layers].sort()).toEqual(['indicators', 'scales', 'series']);
    expect([...t.causes]).toEqual(['tail']);
    expect(inv.pending).toBe(false);
    inv.mark('style');
    inv.mark('annotations');
    expect([...inv.take().layers].sort()).toEqual(['indicators', 'series']);
    expect(CAUSE_LAYERS.viewport).toEqual(['series', 'indicators', 'scales', 'crosshair']);
  });

  it('geometry key changes with price range or bar mapping (tail frames escalate instead of drawing stale scales)', () => {
    const g: GeometryInput = { width: 800, height: 400, dpr: 2, plotW: 736, priceTop: 8, priceH: 300, volH: 60, eventH: 0, priceMin: 99, priceMax: 101, barSpacing: 6, x0: -100, barCount: 500, firstT: 0, mode: 'price', chartType: 'candles' };
    expect(geometryKey(g)).toBe(geometryKey({ ...g }));
    expect(geometryKey(g)).not.toBe(geometryKey({ ...g, priceMax: 101.5 }));
    expect(geometryKey(g)).not.toBe(geometryKey({ ...g, barCount: 501 }));
  });

  it('auto never picks an unadopted (unmeasured) renderer; an explicit available request wins', () => {
    const probe = { canvas2d: true, offscreenCanvas: true, worker: true, webgl2: true };
    const regs = [
      { id: 'webgl2', adopted: false, requires: (p: typeof probe) => p.webgl2, create: () => null as never },
      { id: 'canvas2d', adopted: true, requires: (p: typeof probe) => p.canvas2d, create: () => null as never },
    ];
    expect(selectRenderer(regs, probe)?.id).toBe('canvas2d');
    expect(selectRenderer(regs, probe, 'webgl2')?.id).toBe('webgl2');
    expect(selectRenderer(regs, { ...probe, webgl2: false }, 'webgl2')?.id).toBe('canvas2d');
  });
});
