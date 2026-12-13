import { afterEach, describe, expect, it, vi } from 'vitest';
import { dateKey, isoDate } from '../src/core/time';
import { SessionCalendar } from '../src/core/calendar';
import { parseSnapshot, defaultSnapshot } from '../src/core/snapshot';
import { SnapshotStore, type KeyValueStorage } from '../src/persistence/store';
import { DataError } from '../src/data/source';
import { TwelveDataSource } from '../src/data/twelveDataSource';
import { XNYS } from '../src/data/calendars';
import { ianaZone } from '../src/platform/zone';
import { ResourceTracker } from '../src/sdk/resources';

const ac = () => new AbortController().signal;
const stub = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('XNYS calendar (data layer)', () => {
  const cal = new SessionCalendar(XNYS, ianaZone(XNYS.timezone));
  it('knows holidays, observed holidays, early closes and its own validity range', () => {
    expect(cal.isTradingDay(dateKey('2026-04-03'))).toBe(false); // Good Friday
    expect(cal.isTradingDay(dateKey('2027-06-18'))).toBe(false); // Juneteenth observed (Sat → Fri)
    expect(cal.isTradingDay(dateKey('2026-12-11'))).toBe(true);
    expect(cal.sessionClose(dateKey('2026-11-27')) - cal.sessionOpen(dateKey('2026-11-27'))).toBe(3.5 * 3600_000);
    expect(cal.covers(dateKey('2019-12-31'))).toBe(false);
    expect(cal.covers(dateKey('2027-12-31'))).toBe(true);
  });
});

describe('Twelve Data source (provider stub, no network)', () => {
  it('marks the newest bar provisional only while its session is still open', async () => {
    const values = [
      { datetime: '2026-12-10', open: '10', high: '11', low: '9', close: '10', volume: '1' },
      { datetime: '2026-12-11', open: '10', high: '11', low: '9', close: '10.5', volume: '1' },
    ];
    globalThis.fetch = stub({ status: 'ok', values }) as unknown as typeof fetch;
    const td = new TwelveDataSource(ianaZone);
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 11, 18, 0)); // Fri 13:00 ET — session open
    expect((await td.loadHistory({ symbol: 'AAPL', interval: '1day', limit: 400 }, ac())).bars.at(-1)?.provisional).toBe(true);
    vi.setSystemTime(Date.UTC(2026, 11, 13, 12, 0)); // Sunday — Friday's bar is final
    expect((await td.loadHistory({ symbol: 'AAPL', interval: '1day', limit: 400 }, ac())).bars.at(-1)?.provisional).toBeUndefined();
  });

  it('maps auth failures and "no earnings" answers; asks no earnings for crypto', async () => {
    const td = new TwelveDataSource(ianaZone);
    globalThis.fetch = stub({ status: 'error', code: 401, message: 'apikey incorrect' }) as unknown as typeof fetch;
    await expect(td.loadHistory({ symbol: 'AAPL', interval: '1day', limit: 1 }, ac())).rejects.toMatchObject({ kind: 'auth' });
    globalThis.fetch = stub({ status: 'error', code: 400, message: 'No earning were found for the X instrument.' }) as unknown as typeof fetch;
    expect((await td.loadEvents('AAPL', ac(), ['earnings'])).events).toEqual([]);
    const f = stub({});
    globalThis.fetch = f as unknown as typeof fetch;
    expect(await td.loadEvents('BTC/USD', ac())).toEqual({ events: [], issues: [] });
    expect(f).not.toHaveBeenCalled();
    // a type the plan refuses is reported as an issue; the others still load
    globalThis.fetch = vi.fn(async (u: string) =>
      new Response(JSON.stringify(u.includes('kind=splits') ? { status: 'error', code: 403, message: '/splits is available exclusively with ultra or enterprise plans.' } : { status: 'ok', dividends: [{ ex_date: '2026-11-10', amount: 0.27 }] }), { status: 200 }),
    ) as unknown as typeof fetch;
    const part = await td.loadEvents('AAPL', ac(), ['dividend', 'split']);
    expect(part.events.map((e) => e.type)).toEqual(['dividend']);
    expect(part.issues).toEqual([{ type: 'split', reason: expect.stringMatching(/plan/i), kind: 'entitlement' }]);
    // over the per-minute credit limit: the server answers 429 at once, the job waits and retries
    let n = 0;
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify(n++ === 0 ? { status: 'error', code: 429, reason: 'quota', retryAfterMs: 800, message: 'quota wait' } : { status: 'ok', splits: [{ date: '2020-08-31', description: '4-for-1 split', from_factor: 4, to_factor: 1 }] }), { status: n === 1 ? 429 : 200 }),
    ) as unknown as typeof fetch;
    const retried = await td.loadEvents('AAPL', ac(), ['split']);
    expect(retried.issues).toEqual([]);
    expect(retried.events.map((e) => e.date)).toEqual(['2020-08-31']);
    expect(n).toBe(2);
  });
});

describe('snapshot & persistence', () => {
  it('round-trips and rejects corrupt / foreign / old schema input', () => {
    const s = { ...defaultSnapshot('AAPL'), viewport: { mode: 'range' as const, from: 1, to: 2 }, comparison: { symbols: ['MSFT'] } };
    expect(parseSnapshot(JSON.parse(JSON.stringify(s)))).toEqual(s);
    expect(parseSnapshot(null)).toBeNull();
    expect(parseSnapshot({ ...s, version: 2 })).toBeNull();
    expect(parseSnapshot({ ...s, interval: '2min' })).toBeNull();
    expect(parseSnapshot({ ...s, events: { ...s.events, window: { pre: -99, post: 999 } } })?.events.window).toEqual({ pre: -10, post: 20 });
  });

  it('storage failures degrade to memory with an explicit status', () => {
    const mem = new Map<string, string>();
    const ok: KeyValueStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v), removeItem: (k) => void mem.delete(k) };
    const st = new SnapshotStore('k', ok, () => 0);
    expect(st.load().status).toBe('empty');
    expect(st.save(defaultSnapshot('AAPL'))).toBe(true);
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
    const b = new SnapshotStore('k', broken, () => 0);
    expect(b.load().status).toBe('unavailable');
    expect(b.save(defaultSnapshot('AAPL'))).toBe(false);
  });

  it('snapshot holds parameters only (small, no raw series)', () => {
    const s = JSON.stringify(defaultSnapshot('AAPL'));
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
    const td = new TwelveDataSource(ianaZone);
    const r = await td.loadHistory({ symbol: 'AAPL', interval: '1day', limit: 400 }, ac());
    expect(r.bars.map((b) => [isoDate(b.t), b.c])).toEqual([
      ['2026-12-07', 100],
      ['2026-12-08', 110],
      ['2026-12-09', 99],
    ]);
    globalThis.fetch = stub({
      status: 'ok',
      meta: { currency: 'USD' },
      earnings: [
        { date: '2026-10-29', time: 'After Hours', eps_estimate: 1.98, eps_actual: 2.1, difference: 0.12, surprise_prc: 6.06 },
        { date: '2026-07-30', time: 'Pre Market', eps_estimate: '1.89', eps_actual: null },
        { date: '2026-04-30', time: 'Time Not Supplied' },
      ],
    }) as unknown as typeof fetch;
    const evs = (await td.loadEvents('AAPL', ac(), ['earnings'])).events;
    expect(evs.map((e) => e.timing)).toEqual(['amc', 'bmo', 'unknown']);
    // figures pass through as published; missing stays null (never 0)
    expect(evs.map((e) => e.figures)).toEqual([
      { epsActual: 2.1, epsEstimate: 1.98, currency: 'USD' },
      { epsActual: null, epsEstimate: 1.89, currency: 'USD' },
      { epsActual: null, epsEstimate: null, currency: 'USD' },
    ]);
    globalThis.fetch = stub({ status: 'error', code: 429, message: 'limit' }, 429) as unknown as typeof fetch;
    await expect(td.loadHistory({ symbol: 'AAPL', interval: '1day', limit: 1 }, ac())).rejects.toBeInstanceOf(DataError);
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
