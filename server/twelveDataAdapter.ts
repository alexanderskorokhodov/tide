/**
 * Local Twelve Data adapter (Vite dev-server middleware, Node only).
 *
 *  - The API key is read from the server environment (TWELVE_DATA_API_KEY, e.g. in an
 *    untracked .env.local). It is never sent to the browser, written to storage or logged.
 *  - Without a key every route answers 503 {available:false} and the playground
 *    page shows how to add a key.
 *  - REST calls are cached briefly, de-duplicated and queued inside the plan's per-minute budget.
 *  - Routes: GET /api/td/capabilities, /api/td/time_series, /api/td/earnings,
 *    /api/td/stream (Server-Sent Events bridged from one shared upstream WebSocket).
 *
 * STATUS: REST routes verified against the live API on 2026-12-13. The stream is checked
 * for lifecycle (subscribe/unsubscribe/reconnect without crashing the dev server).
 */
import type { Plugin } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';

const REST = 'https://api.twelvedata.com';
const WS = 'wss://ws.twelvedata.com/v1/quotes/price';
const ALLOWED_INTERVALS = new Set(['1min', '5min', '15min', '1h', '1day', '1week']);
const SYMBOL_RE = /^[A-Z0-9.\-/:]{1,20}$/;

function json(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
}

/** Remove anything that looks like the key from upstream error text before returning it. */
function scrub(text: string, key: string): string {
  return key ? text.split(key).join('[REDACTED]') : text;
}

/**
 * REST budget of the free plan: 8 credits per minute. Calls are queued to stay inside it (a short
 * wait) and answered 429 when the wait would be long; identical requests share one upstream call,
 * and answers are cached briefly so reloads and timeframe round-trips cost nothing.
 */
const PER_MINUTE = Number(process.env.TWELVE_DATA_PER_MINUTE ?? 8);
const MAX_WAIT_MS = 65_000; // a full window: a queued request always gets its slot

interface Cached {
  status: number;
  body: string;
  exp: number;
}

function createRestClient() {
  const calls: number[] = [];
  const cache = new Map<string, Cached>();
  const inflight = new Map<string, Promise<Cached>>();
  let queue: Promise<unknown> = Promise.resolve();

  const slot = (): Promise<number> => {
    // serialised: each caller waits for its own slot in the rolling one-minute window
    const p = queue.then(async () => {
      const now = Date.now();
      while (calls.length && now - calls[0] >= 60_000) calls.shift();
      let wait = 0;
      if (calls.length >= PER_MINUTE) wait = calls[calls.length - PER_MINUTE] + 60_000 - now + 50;
      if (wait > MAX_WAIT_MS) return wait;
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      calls.push(Date.now());
      return 0;
    });
    queue = p.catch(() => 0);
    return p;
  };

  return async (cacheKey: string, ttlMs: number, url: string, key: string): Promise<Cached> => {
    const hit = cache.get(cacheKey);
    if (hit && hit.exp > Date.now()) return hit;
    const running = inflight.get(cacheKey);
    if (running) return running;
    const job = (async (): Promise<Cached> => {
      const tooLong = await slot();
      if (tooLong) {
        return { status: 429, body: JSON.stringify({ status: 'error', code: 429, message: `Лимит Twelve Data (${PER_MINUTE} запросов/мин): повторите через ${Math.ceil(tooLong / 1000)} с` }), exp: 0 };
      }
      const r = await fetch(url);
      const text = scrub(await r.text(), key);
      let ok = r.status === 200;
      try {
        ok = ok && (JSON.parse(text) as { status?: string }).status !== 'error';
      } catch {
        ok = false;
      }
      const res: Cached = { status: r.status, body: text, exp: ok ? Date.now() + ttlMs : 0 };
      if (ok) cache.set(cacheKey, res);
      if (cache.size > 200) cache.delete(cache.keys().next().value as string);
      return res;
    })().finally(() => inflight.delete(cacheKey));
    inflight.set(cacheKey, job);
    return job;
  };
}

export function twelveDataAdapter(getKey: () => string | undefined): Plugin {
  const rest = createRestClient();
  let upstream: WebSocket | null = null;
  const clients = new Map<string, Set<ServerResponse>>();

  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const safeSend = (ws: WebSocket | null, payload: unknown) => {
    try {
      if (ws && ws.readyState === 1) ws.send(JSON.stringify(payload));
    } catch {
      /* a failed send is followed by close → reconnect */
    }
  };

  const ensureUpstream = (key: string) => {
    if (upstream && upstream.readyState <= 1) return;
    const WSImpl = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
    if (!WSImpl) return;
    // every handler works on its own socket `ws`; shared state is touched only while `ws` is current,
    // so a late event from an old socket can never act on (or null out) a newer one
    const ws = new WSImpl(`${WS}?apikey=${encodeURIComponent(key)}`);
    upstream = ws;
    let hb: ReturnType<typeof setInterval> | null = null;
    ws.addEventListener('open', () => {
      if (upstream !== ws) return ws.close();
      const symbols = [...clients.keys()].join(',');
      if (!symbols) return ws.close();
      safeSend(ws, { action: 'subscribe', params: { symbols } });
      hb = setInterval(() => safeSend(ws, { action: 'heartbeat' }), 10_000);
      broadcastAll({ type: 'transport', state: 'open' });
    });
    ws.addEventListener('message', (ev: MessageEvent) => {
      if (upstream !== ws) return;
      let m: Record<string, unknown>;
      try {
        m = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (m.event === 'price' && typeof m.symbol === 'string') {
        const msg = { type: 'price', obs: { symbol: m.symbol, price: Number(m.price), time: Number(m.timestamp) * 1000, dayVolume: m.day_volume ?? null } };
        for (const r of clients.get(m.symbol) ?? []) r.write(`data: ${JSON.stringify(msg)}\n\n`);
      } else if (m.event === 'subscribe-status') {
        const fails = Array.isArray(m.fails) ? m.fails : [];
        if (m.status !== 'ok' || fails.length) broadcastAll({ type: 'subscription', symbol: '*', ok: false, detail: scrub(JSON.stringify(fails), key) });
      }
    });
    ws.addEventListener('close', () => {
      if (hb) clearInterval(hb);
      hb = null;
      if (upstream !== ws) return;
      upstream = null;
      if (!clients.size) return;
      broadcastAll({ type: 'transport', state: 'retrying' });
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (clients.size) ensureUpstream(key);
      }, 3000);
    });
    ws.addEventListener('error', () => {
      /* close follows */
    });
  };

  const broadcastAll = (msg: unknown) => {
    for (const set of clients.values()) for (const r of set) r.write(`data: ${JSON.stringify(msg)}\n\n`);
  };

  return {
    name: 'tide-twelve-data-adapter',
    configureServer(server) {
      server.middlewares.use(async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        if (!req.url?.startsWith('/api/td/')) return next();
        const url = new URL(req.url, 'http://127.0.0.1');
        const key = getKey();
        if (url.pathname === '/api/td/capabilities') {
          return json(res, 200, key ? { available: true } : { available: false, reason: 'TWELVE_DATA_API_KEY не задан в окружении локального сервера' });
        }
        if (!key) return json(res, 503, { available: false, reason: 'no key' });
        const symbol = url.searchParams.get('symbol') ?? '';
        if (!SYMBOL_RE.test(symbol)) return json(res, 400, { error: 'bad symbol' });
        try {
          if (url.pathname === '/api/td/time_series') {
            const interval = url.searchParams.get('interval') ?? '';
            if (!ALLOWED_INTERVALS.has(interval)) return json(res, 400, { error: 'bad interval' });
            const q = new URLSearchParams({ symbol, interval, timezone: 'UTC', order: 'ASC', outputsize: String(Math.min(5000, Number(url.searchParams.get('outputsize') ?? 400))) });
            for (const p of ['start_date', 'end_date']) {
              const v = url.searchParams.get(p);
              if (v && /^[0-9: -]{10,19}$/.test(v)) q.set(p, v);
            }
            const cacheKey = `ts?${q}`;
            q.set('apikey', key);
            const ttl = interval === '1day' || interval === '1week' ? 5 * 60_000 : 30_000;
            const r = await rest(cacheKey, ttl, `${REST}/time_series?${q}`, key);
            return json(res, r.status, JSON.parse(r.body));
          }
          if (url.pathname === '/api/td/earnings') {
            const r = await rest(`earnings?${symbol}`, 6 * 3600_000, `${REST}/earnings?${new URLSearchParams({ symbol, apikey: key })}`, key);
            return json(res, r.status, JSON.parse(r.body));
          }
          if (url.pathname === '/api/td/stream') {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
            let set = clients.get(symbol);
            const isNew = !set;
            if (!set) clients.set(symbol, (set = new Set()));
            set.add(res);
            ensureUpstream(key);
            if (isNew) safeSend(upstream, { action: 'subscribe', params: { symbols: symbol } });
            res.write(`data: ${JSON.stringify({ type: 'transport', state: upstream?.readyState === 1 ? 'open' : 'connecting' })}\n\n`);
            req.on('close', () => {
              set!.delete(res);
              if (set!.size === 0) {
                clients.delete(symbol);
                safeSend(upstream, { action: 'unsubscribe', params: { symbols: symbol } });
              }
              if (clients.size === 0 && upstream) {
                const ws = upstream;
                upstream = null; // its close event is now ignored: no reconnect for nobody
                try {
                  ws.close();
                } catch {
                  /* already closing */
                }
              }
            });
            return;
          }
          return json(res, 404, { error: 'not found' });
        } catch (e) {
          return json(res, 502, { error: scrub((e as Error).message, key) });
        }
      });
    },
  };
}
