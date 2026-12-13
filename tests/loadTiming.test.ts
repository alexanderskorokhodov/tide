import { describe, expect, it } from 'vitest';
import { LoadTimer } from '../src/sdk/loadTiming';

function clock(start = 1000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('LoadTimer (ADR-0012 TTFS/TTFF)', () => {
  it('measures first show and first fresh from creation', () => {
    const c = clock();
    const lt = new LoadTimer(1, c.now);
    c.advance(5);
    lt.begin(1, 'AAPL', '1day');
    lt.frame(1, false); // an empty "Загрузка…" frame is not a show
    c.advance(120);
    lt.arrived(1, 'network');
    lt.frame(1, true);
    expect(lt.snapshot()).toEqual({ firstShowMs: 125, firstShowFrom: 'network', firstFreshMs: 125, lastSwitch: null });
  });

  it('a stale cache paint is a show, not fresh; the network page that follows is fresh', () => {
    const c = clock();
    const lt = new LoadTimer(1, c.now);
    lt.begin(1, 'AAPL', '1day');
    lt.arrived(1, 'cache', false);
    c.advance(16);
    lt.frame(1, true);
    c.advance(300);
    lt.arrived(1, 'network');
    lt.frame(1, true);
    const s = lt.snapshot();
    expect(s.firstShowMs).toBe(16);
    expect(s.firstShowFrom).toBe('cache');
    expect(s.firstFreshMs).toBe(316);
  });

  it('a cache entry within its freshness counts as fresh at once', () => {
    const c = clock();
    const lt = new LoadTimer(1, c.now);
    lt.begin(1, 'AAPL', '1day');
    lt.arrived(1, 'cache', true);
    c.advance(10);
    lt.frame(1, true);
    expect(lt.snapshot()).toMatchObject({ firstShowMs: 10, firstFreshMs: 10 });
  });

  it('ignores bars and frames of an older generation', () => {
    const c = clock();
    const lt = new LoadTimer(1, c.now);
    lt.begin(1, 'AAPL', '1day');
    lt.begin(2, 'MSFT', '1day'); // switched before anything arrived
    lt.arrived(1, 'network');
    lt.frame(2, true);
    expect(lt.snapshot().firstShowMs).toBeNull();
    c.advance(50);
    lt.arrived(2, 'network');
    lt.frame(1, true); // a frame stamped with the old generation
    expect(lt.snapshot().firstShowMs).toBeNull();
    lt.frame(2, true);
    expect(lt.snapshot().firstShowMs).toBe(50);
  });

  it('later switches are timed from the switch and reported separately', () => {
    const c = clock();
    const lt = new LoadTimer(1, c.now);
    lt.begin(1, 'AAPL', '1day');
    c.advance(100);
    lt.arrived(1, 'network');
    lt.frame(1, true);
    c.advance(5000);
    lt.begin(2, 'AAPL', '1h');
    c.advance(40);
    lt.arrived(2, 'network');
    lt.frame(2, true);
    const s = lt.snapshot();
    expect(s.firstShowMs).toBe(100);
    expect(s.lastSwitch).toEqual({ symbol: 'AAPL', interval: '1h', showMs: 40, showFrom: 'network', freshMs: 40 });
  });

  it('host-supplied bars (manual mode) count as a fresh show', () => {
    const c = clock();
    const lt = new LoadTimer(1, c.now);
    lt.begin(1, 'BTC/USD', '1min');
    lt.arrived(1, 'host');
    c.advance(8);
    lt.frame(1, true);
    expect(lt.snapshot()).toMatchObject({ firstShowFrom: 'host', firstShowMs: 8, firstFreshMs: 8 });
  });
});
