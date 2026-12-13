import { describe, expect, it, vi } from 'vitest';
import { FixtureSource } from '../src/data/fixtureSource';
import { DEMO_END, dailyPath, minuteBars, tickPath, demoCalendar, hashSeed } from '../src/data/fixtures/generator';
import { aggregate, findGaps } from '../src/core/timeframes';
import { dateKey, isoDate } from '../src/core/time';
import { parseSnapshot, defaultSnapshot } from '../src/core/snapshot';
import { SnapshotStore, type KeyValueStorage } from '../src/persistence/store';
import { DataError } from '../src/data/source';
import { TwelveDataSource } from '../src/data/twelveDataSource';
import { ResourceTracker } from '../src/sdk/resources';

const ac = () => new AbortController().signal;

describe('fixtures', () => {
  it('are deterministic', () => {
    const a = dailyPath('DEMO-A');
    const sig = hashSeed(JSON.stringify(a.slice(-50)));
    expect(hashSeed(JSON.stringify(dailyPath('DEMO-A').slice(-50)))).toBe(sig);
    expect(tickPath('DEMO-B', dateKey(DEMO_END))[100]).toBe(tickPath('DEMO-B', dateKey(DEMO_END))[100]);
  });

  it('timeframes are consistent: daily bar of an intraday day = aggregate of its minutes', async () => {
    const src = new FixtureSource({ latencyMs: 0 });
    const day = dateKey('2026-12-09');
    const daily = (await src.loadHistory({ symbol: 'DEMO-A', interval: '1day', range: { from: day, to: day }, limit: 10 }, ac())).bars[0];
    const fromMinutes = aggregate(minuteBars('DEMO-A', day), '1min', '1day', demoCalendar)[0];
    expect(daily).toMatchObject({ o: fromMinutes.o, h: fromMinutes.h, l: fromMinutes.l, c: fromMinutes.c });
    const h1 = (await src.loadHistory({ symbol: 'DEMO-A', interval: '1h', range: { from: demoCalendar.sessionOpen(day), to: demoCalendar.sessionClose(day) }, limit: 10 }, ac())).bars;
    expect(h1[h1.length - 1].c).toBe(daily.c);
    expect(Math.max(...h1.map((b) => b.h))).toBe(daily.h);
  });

  it('injected defects are explicit gaps (missing day, intraday outage)', async () => {
    const src = new FixtureSource({ latencyMs: 0 });
    const r = await src.loadHistory({ symbol: 'DEMO-B', interval: '1day', range: { from: dateKey('2026-03-01'), to: dateKey('2026-03-31') }, limit: 100 }, ac());
    const gaps = findGaps(r.bars, '1day', demoCalendar);
    expect(gaps.map((g) => isoDate(g.from))).toEqual(['2026-03-10']);
    const day = dateKey('2026-12-08');
    const m = await src.loadHistory({ symbol: 'DEMO-A', interval: '1min', range: { from: demoCalendar.sessionOpen(day), to: demoCalendar.sessionClose(day) }, limit: 500 }, ac());
    const g = findGaps(m.bars, '1min', demoCalendar);
    expect(g).toHaveLength(1);
    expect(g[0].count).toBe(7); // 11:02..11:08
  });

  it('history paging returns older pages without overlap; earliestReached at the start', async () => {
    const src = new FixtureSource({ latencyMs: 0 });
    const p1 = await src.loadHistory({ symbol: 'DEMO-A', interval: '1day', limit: 400 }, ac());
    const p2 = await src.loadHistory({ symbol: 'DEMO-A', interval: '1day', limit: 400, endBefore: p1.bars[0].t }, ac());
    expect(p2.bars[p2.bars.length - 1].t).toBeLessThan(p1.bars[0].t);
    expect(p1.earliestReached).toBe(false);
    expect(p2.earliestReached).toBe(true);
    expect(p1.bars[p1.bars.length - 1].provisional).toBe(true); // replay day still forming
  });

  it('slower responses can arrive later than newer requests (the chart must drop them by generation)', async () => {
    const src = new FixtureSource({ latencyMs: 20 });
    const order: string[] = [];
    await Promise.all([
      src.loadHistory({ symbol: 'DEMO-B', interval: '1day', limit: 10 }, ac()).then(() => order.push('B (older request)')),
      src.loadHistory({ symbol: 'DEMO-IDX', interval: '1day', limit: 10 }, ac()).then(() => order.push('IDX (newer request)')),
    ]);
    expect(order[0]).toBe('IDX (newer request)');
  });

  it('abort rejects with DataError(aborted)', async () => {
    const src = new FixtureSource({ latencyMs: 50 });
    const c = new AbortController();
    const p = src.loadHistory({ symbol: 'DEMO-A', interval: '1day', limit: 10 }, c.signal);
    c.abort();
    await expect(p).rejects.toMatchObject({ kind: 'aborted' });
  });

  it('stream: replay observations equal the official path; duplicates/out-of-order/disconnect are simulated; cleanup stops timers', async () => {
    vi.useFakeTimers();
    const src = new FixtureSource({ latencyMs: 0, speed: 1 });
    const msgs: string[] = [];
    const prices: number[] = [];
    const off = src.subscribe('DEMO-A', (m) => {
      msgs.push(m.type === 'transport' ? `transport:${m.state}` : m.type);
      if (m.type === 'price') prices.push(m.obs.time);
    });
    await vi.advanceTimersByTimeAsync(3000);
    expect(prices.length).toBe(3);
    src.duplicateNext(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(prices.length).toBe(5);
    expect(prices[3]).toBe(prices[4]);
    src.disconnect();
    await vi.advanceTimersByTimeAsync(4000);
    const during = prices.length;
    expect(msgs).toContain('transport:retrying');
    const mark = msgs.length;
    src.reconnect();
    await vi.advanceTimersByTimeAsync(2000);
    expect(msgs.slice(mark)).toContain('transport:open');
    expect(prices.length).toBeGreaterThan(during);
    off();
    expect(src.activeSubscriptions()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});

describe('snapshot & persistence', () => {
  it('round-trips and rejects corrupt / foreign / old schema input', () => {
    const s = { ...defaultSnapshot('DEMO-A'), viewport: { mode: 'range' as const, from: 1, to: 2 }, comparison: { symbols: ['DEMO-B'] } };
    expect(parseSnapshot(JSON.parse(JSON.stringify(s)))).toEqual(s);
    expect(parseSnapshot(null)).toBeNull();
    expect(parseSnapshot({ ...s, version: 2 })).toBeNull();
    expect(parseSnapshot({ ...s, interval: '2min' })).toBeNull();
    expect(parseSnapshot({ ...s, events: { ...s.events, window: { pre: -99, post: 999 } } })?.events.window).toEqual({ pre: -10, post: 20 });
  });

  it('storage failures degrade to memory with an explicit status', () => {
    const mem = new Map<string, string>();
    const ok: KeyValueStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v), removeItem: (k) => void mem.delete(k) };
    const st = new SnapshotStore('k', ok);
    expect(st.load().status).toBe('empty');
    expect(st.save(defaultSnapshot('DEMO-A'))).toBe(true);
    expect(st.load().status).toBe('ok');
    mem.set('k', '{"schema":"tide-context","version":1,"symbol":');
    expect(st.load().status).toBe('corrupted');
    const broken: KeyValueStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {},
    };
    const b = new SnapshotStore('k', broken);
    expect(b.load().status).toBe('unavailable');
    expect(b.save(defaultSnapshot('DEMO-A'))).toBe(false);
  });

  it('snapshot holds parameters only (small, no raw series)', () => {
    const s = JSON.stringify(defaultSnapshot('DEMO-A'));
    expect(s.length).toBeLessThan(1024);
    expect(s).not.toMatch(/"o":|"bars"/);
  });
});

describe('Twelve Data adapter shape (provider stub, no network)', () => {
  it('descending provider values become ascending bars; earnings timing maps to bmo/amc/unknown', async () => {
    const stub = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));
    globalThis.fetch = stub({
      status: 'ok',
      values: [
        { datetime: '2026-12-09', open: '99.0', high: '99.0', low: '99.0', close: '99.0', volume: '1000' },
        { datetime: '2026-12-08', open: '110.0', high: '110.0', low: '110.0', close: '110.0', volume: '1000' },
        { datetime: '2026-12-07', open: '100.0', high: '100.0', low: '100.0', close: '100.0', volume: '1000' },
      ],
    }) as unknown as typeof fetch;
    const td = new TwelveDataSource();
    const r = await td.loadHistory({ symbol: 'DEMOA', interval: '1day', limit: 400 }, ac());
    expect(r.bars.map((b) => [isoDate(b.t), b.c])).toEqual([
      ['2026-12-07', 100],
      ['2026-12-08', 110],
      ['2026-12-09', 99],
    ]);
    globalThis.fetch = stub({ status: 'ok', earnings: [{ date: '2026-10-29', time: 'After Hours' }, { date: '2026-07-30', time: 'Pre Market' }, { date: '2026-04-30', time: 'Time Not Supplied' }] }) as unknown as typeof fetch;
    const evs = await td.loadEvents('DEMOA', ac());
    expect(evs.map((e) => e.timing)).toEqual(['amc', 'bmo', 'unknown']);
    globalThis.fetch = stub({ status: 'error', code: 429, message: 'limit' }, 429) as unknown as typeof fetch;
    await expect(td.loadHistory({ symbol: 'DEMOA', interval: '1day', limit: 1 }, ac())).rejects.toBeInstanceOf(DataError);
  });
});

describe('ResourceTracker', () => {
  it('dispose releases listeners, timers, requests and subscriptions (idempotent)', () => {
    const r = new ResourceTracker();
    const target = new EventTarget();
    let unsubscribed = 0;
    r.listen(target, 'x', () => {});
    r.timeout(() => {}, 10_000);
    r.interval(() => {}, 10_000);
    const req = r.request();
    r.subscription(() => unsubscribed++);
    expect(Object.values(r.counts()).reduce((a, b) => a + b, 0)).toBe(5);
    r.dispose();
    r.dispose();
    expect(Object.values(r.counts()).every((v) => v === 0)).toBe(true);
    expect(req.signal.aborted).toBe(true);
    expect(unsubscribed).toBe(1);
  });
});
