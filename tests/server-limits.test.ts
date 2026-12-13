// Public /api/td/* endpoints must stay bounded no matter what a caller sends (no network here).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createRestClient, twelveDataAdapter, MAX_QUEUED, MAX_STREAM_SYMBOLS } from '../server/twelveDataAdapter';

type Mw = (req: unknown, res: unknown, next: () => void) => Promise<void> | void;

function adapter(): Mw {
  let mw: Mw = () => {};
  const plugin = twelveDataAdapter(() => 'not-a-real-key') as unknown as { configureServer(s: unknown): void };
  plugin.configureServer({ middlewares: { use: (fn: Mw) => (mw = fn) } });
  return mw;
}

function call(mw: Mw, url: string) {
  const req = Object.assign(new EventEmitter(), { url });
  const res = { status: 0, body: '', writes: [] as string[] };
  const r = {
    writeHead: (s: number) => void (res.status = s),
    setHeader: () => {},
    write: (s: string) => void res.writes.push(s),
    end: (b?: string) => void (res.body = b ?? ''),
    set statusCode(s: number) {
      res.status = s;
    },
  };
  return { req, res, done: mw(req, r, () => {}) };
}

const g = globalThis as { fetch: typeof fetch; WebSocket?: unknown };
const realFetch = g.fetch;
const realWS = g.WebSocket;
afterEach(() => {
  g.fetch = realFetch;
  g.WebSocket = realWS;
});

describe('server adapter limits', () => {
  it('rejects a non-integer or non-positive outputsize without calling the provider', async () => {
    const urls: string[] = [];
    g.fetch = (async (u: string) => (urls.push(u), new Response('{"values":[]}'))) as typeof fetch;
    const mw = adapter();
    for (const v of ['NaN', '-7', '1.5', 'abc', '0']) {
      const c = call(mw, `/api/td/time_series?symbol=AAPL&interval=1day&outputsize=${v}`);
      await c.done;
      expect(c.res.status, v).toBe(400);
    }
    expect(urls).toEqual([]);
  });

  it('answers 429 at once instead of queueing without bound', async () => {
    // budget 1/min: the first call takes it, every other unique key waits in the queue
    const rest = createRestClient({ limit: 1, fetch: (async () => new Response('{"values":[]}')) as typeof fetch });
    const all = Array.from({ length: MAX_QUEUED + 50 }, (_, i) => rest(`k${i}`, 60_000, `u${i}`, 'K'));
    await Promise.resolve();
    expect(rest.usage().queued.interactive).toBeLessThanOrEqual(MAX_QUEUED);
    const rejected = await Promise.all(all.slice(MAX_QUEUED + 1));
    expect(rejected.every((r) => r.status === 429)).toBe(true);
  });

  it('refuses a new stream symbol beyond the cap and does not subscribe it upstream', () => {
    const sent: string[] = [];
    g.WebSocket = class {
      readyState = 1;
      addEventListener() {}
      send(s: string) {
        sent.push(s);
      }
      close() {}
    };
    vi.useFakeTimers();
    const mw = adapter();
    const clients = Array.from({ length: MAX_STREAM_SYMBOLS + 10 }, (_, i) => call(mw, `/api/td/stream?symbol=S${i}`));
    const refused = clients.filter((c) => c.res.status === 429);
    expect(refused.length).toBe(10);
    expect(sent.some((s) => s.includes(`S${MAX_STREAM_SYMBOLS}"`))).toBe(false);
    // a client of an already streamed symbol is still served
    expect(call(mw, '/api/td/stream?symbol=S0').res.status).toBe(200);
    for (const c of clients) c.req.emit('close');
    vi.useRealTimers();
  });
});
