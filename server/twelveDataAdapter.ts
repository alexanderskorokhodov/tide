/**
 * Local Twelve Data adapter (Vite dev-server middleware, Node only).
 *
 *  - The API key is read from the server environment (TWELVE_DATA_API_KEY, e.g. in an
 *    untracked .env.local). It is never sent to the browser, written to storage or logged.
 *  - Without a key every route answers 503 {available:false} and the playground
 *    page shows how to add a key.
 *  - REST calls are cached, de-duplicated and queued inside the plan's per-minute CREDIT budget:
 *    each endpoint has a weight (Twelve Data "API credits"); the budget is learned from the
 *    `api-credits-*` response headers (or TWELVE_DATA_CREDITS_PER_MINUTE). Interactive requests
 *    go first; background ones use only the budget above a reserve.
 *  - Routes: GET /api/td/capabilities, /api/td/time_series, /api/td/events?kind=…, /api/td/catalog,
 *    /api/td/stream (Server-Sent Events bridged from one shared upstream WebSocket),
 *    /api/td/usage (engineering: quota as seen in headers, no credit spent).
 *
 * STATUS: REST routes verified against the live API on 2026-12-13. The stream is checked
 * for lifecycle (subscribe/unsubscribe/reconnect without crashing the dev server).
 */
import type { Plugin } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { gzipSync } from 'node:zlib';

const REST = 'https://api.twelvedata.com';
const WS = 'wss://ws.twelvedata.com/v1/quotes/price';
const ALLOWED_INTERVALS = new Set(['1min', '5min', '15min', '1h', '1day', '1week']);
const SYMBOL_RE = /^[A-Z0-9.\-/:]{1,20}$/;
/** Exchange MIC of a listing (one ticker trades on several exchanges: TSLA on NASDAQ, LSE, BMV…). */
const MIC_RE = /^[A-Z0-9_]{3,20}$/;
/** Free-text instrument search: letters (any script), digits, a few separators. */
const SEARCH_RE = /^[\p{L}\p{N} .\-/:&]{1,40}$/u;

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
 * Quota policy. The plan limit is not hard-coded: it is learned from the `api-credits-used` /
 * `api-credits-left` headers of the calls Tide makes anyway (no extra /api_usage call, which would
 * itself cost a credit), or set with TWELVE_DATA_CREDITS_PER_MINUTE. Until the first answer the
 * adapter assumes the smallest plan (8/min) and sends one call at a time.
 *
 *  - interactive requests (the series the user is looking at) are served first;
 *  - background requests (older pages, comparisons, reconciliation, events) may only use the
 *    budget above a reserve kept for interactive ones, and wait longer;
 *  - identical requests share one upstream call, answers are cached per TTL;
 *  - a request that would wait too long is answered 429 with `retryAfterMs`, so the page can say
 *    "waiting for data" instead of failing.
 */
const MAX_WAIT_MS = { interactive: 65_000, background: 125_000 };
/** Waiting requests per priority class. A page needs a dozen at most; beyond this the answer is 429 at once. */
export const MAX_QUEUED = 100;
/** Distinct symbols bridged from the one upstream WebSocket; a new symbol beyond this is refused (429). */
export const MAX_STREAM_SYMBOLS = 50;
const ASSUMED_LIMIT = 8;
const PLAN_DENIAL_TTL_MS = 6 * 3600_000;
const PLAN_RE = /plan|upgrade|subscri|exclusively|available starting|not available with your/i;

export type Priority = 'interactive' | 'background';

export const EVENT_ENDPOINTS: Record<string, { path: string; params: Record<string, string>; credits: number; ttlMs: number }> = {
  earnings: { path: 'earnings', params: { outputsize: '1000' }, credits: 20, ttlMs: 6 * 3600_000 },
  dividends: { path: 'dividends', params: { range: 'full' }, credits: 20, ttlMs: 12 * 3600_000 },
  splits: { path: 'splits', params: { range: 'full' }, credits: 20, ttlMs: 12 * 3600_000 },
  insider: { path: 'insider_transactions', params: {}, credits: 200, ttlMs: 6 * 3600_000 },
  analyst: { path: 'analyst_ratings/us_equities', params: { outputsize: '1000' }, credits: 200, ttlMs: 6 * 3600_000 },
  press: { path: 'press_releases', params: { outputsize: '10' }, credits: 1, ttlMs: 30 * 60_000 },
  price_target: { path: 'price_target', params: {}, credits: 75, ttlMs: 6 * 3600_000 },
  recommendations: { path: 'recommendations', params: {}, credits: 100, ttlMs: 6 * 3600_000 },
  income: { path: 'income_statement', params: { period: 'quarterly' }, credits: 100, ttlMs: 12 * 3600_000 },
  earnings_estimate: { path: 'earnings_estimate', params: {}, credits: 20, ttlMs: 6 * 3600_000 },
  revenue_estimate: { path: 'revenue_estimate', params: {}, credits: 20, ttlMs: 6 * 3600_000 },
  filing: { path: 'edgar_filings/archive', params: {}, credits: 100, ttlMs: 6 * 3600_000 },
};

interface Cached {
  status: number;
  body: string;
  exp: number;
}

export interface QuotaUsage {
  creditsPerMinute: number | null;
  learnedFrom: 'env' | 'headers' | 'assumed';
  last: { used: number; left: number; at: number } | null;
  queued: Record<Priority, number>;
  upstreamCalls: number;
  cacheHits: number;
  coalesced: number;
  rateLimited: number;
  planRestricted: { endpoint: string; message: string; at: number }[];
}

/** Next minute boundary of the provider's window (+ slack), for "left: 0" and upstream 429. */
const nextMinute = (now: number) => Math.ceil((now + 1) / 60_000) * 60_000 + 250;

export function createRestClient(opts: { fetch?: typeof fetch; now?: () => number; limit?: number | null } = {}) {
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const envLimit = opts.limit === undefined ? Number(process.env.TWELVE_DATA_CREDITS_PER_MINUTE) || null : opts.limit;
  let limit: number | null = envLimit;
  let learnedFrom: QuotaUsage['learnedFrom'] = envLimit ? 'env' : 'assumed';
  let last: QuotaUsage['last'] = null;
  let blockedUntil = 0;
  const calls: { t: number; credits: number }[] = [];
  const stats = { upstreamCalls: 0, cacheHits: 0, coalesced: 0, rateLimited: 0 };
  const planRestricted: QuotaUsage['planRestricted'] = [];
  const cache = new Map<string, Cached>();
  const inflight = new Map<string, Promise<Cached>>();

  interface Waiter {
    credits: number;
    priority: Priority;
    since: number;
    go(waitedTooLong: number): void;
  }
  const queues: Record<Priority, Waiter[]> = { interactive: [], background: [] };
  let running = 0; // calls sent while the limit is still unknown (one at a time then)
  let timer: ReturnType<typeof setTimeout> | null = null;

  const used = (t: number) => {
    while (calls.length && t - calls[0].t >= 60_000) calls.shift();
    return calls.reduce((a, c) => a + c.credits, 0);
  };

  /** ms until `need` credits fit under `cap` in the rolling window (0 = now). */
  const waitFor = (need: number, cap: number, t: number): number => {
    if (t < blockedUntil) return blockedUntil - t;
    let u = used(t);
    if (u + need <= cap) return 0;
    for (const c of calls) {
      u -= c.credits;
      if (u + need <= cap) return c.t + 60_000 - t + 50;
    }
    return 60_000;
  };

  const pump = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    const t = now();
    const cap = limit ?? ASSUMED_LIMIT;
    const reserve = limit ? Math.max(1, Math.floor(limit * 0.2)) : 0;
    let nextIn = Infinity;
    for (const priority of ['interactive', 'background'] as const) {
      const q = queues[priority];
      while (q.length) {
        if (limit === null && running > 0) return; // learn the plan from the first answer
        const w = q[0];
        const need = Math.min(w.credits, cap);
        const wait = waitFor(need, priority === 'interactive' ? cap : Math.max(1, cap - reserve), t);
        if (wait > 0) {
          if (t - w.since + wait > MAX_WAIT_MS[priority]) {
            q.shift();
            stats.rateLimited++;
            w.go(wait);
            continue;
          }
          nextIn = Math.min(nextIn, wait);
          break; // keep order inside a priority class
        }
        q.shift();
        calls.push({ t, credits: need });
        w.go(0);
      }
      if (priority === 'interactive' && queues.interactive.length) break; // background waits behind
    }
    if (nextIn < Infinity) timer = setTimeout(pump, nextIn);
  };

  const slot = (credits: number, priority: Priority): Promise<number> =>
    new Promise((go) => {
      if (queues[priority].length >= MAX_QUEUED) {
        stats.rateLimited++;
        return go(5000);
      }
      queues[priority].push({ credits, priority, since: now(), go });
      pump();
    });

  /** Provider quota headers of an answer → the plan limit and the provider's own count for this minute. */
  const learn = (h: Headers) => {
    const u = Number(h.get('api-credits-used'));
    const l = Number(h.get('api-credits-left'));
    if (!h.has('api-credits-used') || !h.has('api-credits-left') || !Number.isFinite(u) || !Number.isFinite(l)) return;
    const t = now();
    last = { used: u, left: l, at: t };
    if (learnedFrom !== 'env' && u + l > 0) {
      limit = u + l;
      learnedFrom = 'headers';
    }
    // the provider's count wins over the local estimate (other clients may share the key)
    const local = used(t);
    if (u > local) calls.push({ t, credits: u - local });
    if (l <= 0) blockedUntil = nextMinute(t);
  };

  /** Bounded answer cache (FIFO, 200 entries): plan denials count against the bound too. */
  const remember = (cacheKey: string, entry: Cached) => {
    cache.set(cacheKey, entry);
    if (cache.size > 200) cache.delete(cache.keys().next().value as string);
  };

  const client = async (cacheKey: string, ttlMs: number, url: string, key: string, credits = 1, priority: Priority = 'interactive', endpoint = ''): Promise<Cached> => {
    const hit = cache.get(cacheKey);
    if (hit && hit.exp > now()) {
      stats.cacheHits++;
      return hit;
    }
    const runningJob = inflight.get(cacheKey);
    if (runningJob) {
      stats.coalesced++;
      return runningJob;
    }
    const job = (async (): Promise<Cached> => {
      const tooLong = await slot(credits, priority);
      if (tooLong) {
        return { status: 429, body: JSON.stringify({ status: 'error', code: 429, reason: 'quota', retryAfterMs: tooLong, message: 'quota wait' }), exp: 0 };
      }
      running++;
      try {
        stats.upstreamCalls++;
        const r = await doFetch(url);
        learn(r.headers);
        const text = scrub(await r.text(), key);
        type TdBody = { status?: string; code?: number; message?: string };
        let parsed: TdBody | null;
        try {
          parsed = JSON.parse(text) as TdBody;
        } catch {
          parsed = null;
        }
        const ok = r.status === 200 && !!parsed && parsed.status !== 'error';
        if (!ok && parsed) {
          const code = parsed.code ?? r.status;
          const msg = parsed.message ?? '';
          if (code === 429) {
            const t = now();
            blockedUntil = nextMinute(t);
            const body = JSON.stringify({ ...parsed, reason: 'quota', retryAfterMs: blockedUntil - t });
            return { status: 429, body, exp: 0 };
          }
          if (code === 403 || (code !== 401 && PLAN_RE.test(msg))) {
            planRestricted.unshift({ endpoint, message: msg.slice(0, 200), at: now() });
            planRestricted.length = Math.min(planRestricted.length, 20);
            // a plan restriction does not change within a session: remember it (no credits, no queue wait on reload)
            const denied: Cached = { status: r.status, body: JSON.stringify({ ...parsed, reason: 'plan' }), exp: now() + PLAN_DENIAL_TTL_MS };
            remember(cacheKey, denied);
            return denied;
          }
        }
        const res: Cached = { status: r.status, body: text, exp: ok ? now() + ttlMs : 0 };
        if (ok) remember(cacheKey, res);
        return res;
      } finally {
        running--;
        pump();
      }
    })().finally(() => inflight.delete(cacheKey));
    inflight.set(cacheKey, job);
    return job;
  };
  const usage = (): QuotaUsage => ({
    creditsPerMinute: limit,
    learnedFrom,
    last,
    queued: { interactive: queues.interactive.length, background: queues.background.length },
    ...stats,
    planRestricted: [...planRestricted],
  });
  return Object.assign(client, { usage });
}

/**
 * Instrument catalog (ADR-0018): the browsable list behind the search box. Loaded once from the
 * provider's reference lists (4 calls, not one per keystroke), compacted and cached here for a day;
 * the browser keeps it for CATALOG_BROWSER_MAX_AGE_S as well. Which listings can be charted is
 * decided by the http-client adapter (session calendars), not here.
 */
export const CATALOG_TTL_MS = 24 * 3600_000;
/** A catalog with a list missing (plan / provider error) is retried sooner. */
export const CATALOG_PARTIAL_TTL_MS = 10 * 60_000;
export const CATALOG_BROWSER_MAX_AGE_S = 6 * 3600;
export const CATALOG_LISTS = {
  stocks: 'stocks?country=United%20States',
  etf: 'etf?country=United%20States',
  crypto: 'cryptocurrencies',
  forex: 'forex_pairs',
} as const;
export type CatalogList = keyof typeof CATALOG_LISTS;

/** [symbol, name, exchange, mic, currency, type] */
export type CatalogListing = [string, string, string, string, string, string];
/** [symbol, base name, quote name] */
export type CatalogPair = [string, string, string];
export interface CatalogPayload {
  v: 1;
  fetchedAt: number;
  listings: CatalogListing[];
  crypto: CatalogPair[];
  forex: CatalogPair[];
  /** Lists the provider did not give (plan restriction or error): the client falls back to remote search. */
  missing: CatalogList[];
}

type Row = Record<string, unknown>;
/** OTC venues: no exchange session and over half of the US list — left to the remote search. */
const OTC_MICS = new Set(['PINX', 'PSGM', 'OTCB', 'OTCQ', 'EXPM', 'OTCM']);
const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** Provider reference lists → compact catalog (pure; unit-tested). `null` = that list is missing. */
export function compactCatalog(lists: Partial<Record<CatalogList, Row[] | null>>, fetchedAt: number): CatalogPayload {
  const missing = (Object.keys(CATALOG_LISTS) as CatalogList[]).filter((k) => !lists[k]);
  const listings: CatalogListing[] = [];
  const seen = new Set<string>();
  for (const [list, rows] of [['stocks', lists.stocks], ['etf', lists.etf]] as const) {
    for (const r of rows ?? []) {
      const symbol = str(r.symbol);
      const mic = str(r.mic_code);
      if (!symbol || OTC_MICS.has(mic) || seen.has(`${symbol}|${mic}`)) continue;
      seen.add(`${symbol}|${mic}`);
      listings.push([symbol, str(r.name) || symbol, str(r.exchange), mic, str(r.currency), list === 'etf' ? 'ETF' : str(r.type)]);
    }
  }
  const pairs = (rows: Row[] | null | undefined): CatalogPair[] => {
    const out: CatalogPair[] = [];
    const s = new Set<string>();
    for (const r of rows ?? []) {
      const symbol = str(r.symbol);
      if (!symbol || s.has(symbol)) continue;
      s.add(symbol);
      out.push([symbol, str(r.currency_base), str(r.currency_quote)]);
    }
    return out;
  };
  return { v: 1, fetchedAt, listings, crypto: pairs(lists.crypto), forex: pairs(lists.forex), missing };
}

export function twelveDataAdapter(getKey: () => string | undefined): Plugin {
  const rest = createRestClient();
  let catalog: { body: string; gz: Buffer; exp: number } | null = null;
  let catalogJob: Promise<{ status: number; body: string }> | null = null;
  const loadCatalog = async (key: string): Promise<{ status: number; body: string }> => {
    const names = Object.keys(CATALOG_LISTS) as CatalogList[];
    // one list at a time (large answers; parallel ones were reset by the provider), one retry on a network failure
    const answers: (Awaited<ReturnType<typeof rest>> | null)[] = [];
    for (const n of names) {
      const path = CATALOG_LISTS[n];
      const sep = path.includes('?') ? '&' : '?';
      // short TTL in the shared answer cache: the compact catalog below is what is kept
      const call = () => rest(`catalog:${n}`, 60_000, `${REST}/${path}${sep}apikey=${encodeURIComponent(key)}`, key, 1, 'interactive', `catalog:${n}`);
      answers.push(await call().catch(() => call().catch(() => null)));
    }
    const lists: Partial<Record<CatalogList, Row[] | null>> = {};
    names.forEach((n, k) => {
      const a = answers[k];
      if (!a || a.status !== 200) return void (lists[n] = null);
      try {
        const b = JSON.parse(a.body) as { status?: string; data?: Row[] };
        lists[n] = b.status === 'error' || !Array.isArray(b.data) ? null : b.data;
      } catch {
        lists[n] = null;
      }
    });
    const payload = compactCatalog(lists, Date.now());
    if (payload.missing.length === names.length) {
      // nothing came: pass the first provider answer through (quota → 429 with retryAfterMs)
      const first = answers.find((a) => a && a.status !== 200);
      return first ? { status: first.status, body: first.body } : { status: 502, body: JSON.stringify({ error: 'catalog unavailable' }) };
    }
    const body = JSON.stringify(payload);
    catalog = { body, gz: gzipSync(body), exp: Date.now() + (payload.missing.length ? CATALOG_PARTIAL_TTL_MS : CATALOG_TTL_MS) };
    return { status: 200, body };
  };
  let upstream: WebSocket | null = null;
  const clients = new Map<string, Set<ServerResponse>>();

  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Failed/short-lived upstream connections in a row: reconnect delay 3 s → 6 s → … → 60 s; a price message resets it. */
  let reconnectAttempts = 0;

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
        reconnectAttempts = 0;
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
      }, Math.min(60_000, 3000 * 2 ** reconnectAttempts++));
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
          return json(res, 200, key ? { available: true } : { available: false, reason: 'TWELVE_DATA_API_KEY is not set in the local server environment' });
        }
        // engineering only (dev panel / report): quota as seen in response headers; costs no credit
        if (url.pathname === '/api/td/usage') return json(res, 200, rest.usage());
        if (!key) return json(res, 503, { available: false, reason: 'no key' });
        if (url.pathname === '/api/td/catalog') {
          // browsable instrument list (ADR-0018): one load, cached here and in the browser
          if (!(catalog && catalog.exp > Date.now())) {
            catalogJob ??= loadCatalog(key).finally(() => (catalogJob = null));
            const r = await catalogJob;
            if (r.status !== 200) {
              res.statusCode = r.status;
              res.setHeader('content-type', 'application/json; charset=utf-8');
              res.setHeader('cache-control', 'no-store');
              return res.end(r.body);
            }
          }
          const c = catalog!;
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.setHeader('cache-control', `private, max-age=${CATALOG_BROWSER_MAX_AGE_S}`);
          res.setHeader('vary', 'accept-encoding');
          if (/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
            res.setHeader('content-encoding', 'gzip');
            return res.end(c.gz);
          }
          return res.end(c.body);
        }
        if (url.pathname === '/api/td/symbol_search') {
          // instrument search by ticker or name (Twelve Data /symbol_search, 1 credit, cached 1 h)
          const text = (url.searchParams.get('q') ?? '').trim();
          if (!SEARCH_RE.test(text)) return json(res, 400, { error: 'bad query' });
          const q = new URLSearchParams({ symbol: text, outputsize: '30' });
          const cacheKey = `symbol_search?${q}`;
          q.set('apikey', key);
          try {
            const r = await rest(cacheKey, 3600_000, `${REST}/symbol_search?${q}`, key, 1, 'interactive', 'symbol_search');
            return json(res, r.status, JSON.parse(r.body));
          } catch (e) {
            return json(res, 502, { error: scrub((e as Error).message, key) });
          }
        }
        const symbol = url.searchParams.get('symbol') ?? '';
        const mic = url.searchParams.get('mic_code');
        const priority: Priority = url.searchParams.get('priority') === 'background' ? 'background' : 'interactive';
        if (!SYMBOL_RE.test(symbol)) return json(res, 400, { error: 'bad symbol' });
        try {
          if (url.pathname === '/api/td/time_series') {
            const interval = url.searchParams.get('interval') ?? '';
            if (!ALLOWED_INTERVALS.has(interval)) return json(res, 400, { error: 'bad interval' });
            // integer 1…5000 only: NaN / negative / fractional values used to reach the provider (a credit for an error)
            const outputsize = Number(url.searchParams.get('outputsize') ?? 400);
            if (!Number.isInteger(outputsize) || outputsize < 1) return json(res, 400, { error: 'bad outputsize' });
            const q = new URLSearchParams({ symbol, interval, timezone: 'UTC', order: 'ASC', outputsize: String(Math.min(5000, outputsize)) });
            if (mic && MIC_RE.test(mic)) q.set('mic_code', mic);
            for (const p of ['start_date', 'end_date']) {
              const v = url.searchParams.get(p);
              if (v && /^[0-9: -]{10,19}$/.test(v)) q.set(p, v);
            }
            const cacheKey = `ts?${q}`;
            q.set('apikey', key);
            const ttl = interval === '1day' || interval === '1week' ? 5 * 60_000 : 30_000;
            const r = await rest(cacheKey, ttl, `${REST}/time_series?${q}`, key, 1, priority, 'time_series');
            return json(res, r.status, JSON.parse(r.body));
          }
          if (url.pathname === '/api/td/events') {
            const kind = url.searchParams.get('kind') ?? '';
            const ep = Object.prototype.hasOwnProperty.call(EVENT_ENDPOINTS, kind) ? EVENT_ENDPOINTS[kind] : null;
            if (!ep) return json(res, 400, { error: 'unknown event kind' });
            const q = new URLSearchParams({ symbol, ...ep.params });
            if (mic && MIC_RE.test(mic)) q.set('mic_code', mic);
            const page = url.searchParams.get('page');
            if (kind === 'press' && page && /^[1-5]$/.test(page)) q.set('page', page);
            const form = url.searchParams.get('form_type');
            if (kind === 'filing' && form && /^(8-K|10-Q|10-K)$/.test(form)) q.set('form_type', form);
            const cacheKey = `${ep.path}?${q}`;
            q.set('apikey', key);
            const r = await rest(cacheKey, ep.ttlMs, `${REST}/${ep.path}?${q}`, key, ep.credits, 'background', `events:${kind}`);
            return json(res, r.status, JSON.parse(r.body));
          }
          if (url.pathname === '/api/td/stream') {
            if (!clients.has(symbol) && clients.size >= MAX_STREAM_SYMBOLS) return json(res, 429, { error: 'too many streamed symbols', retryAfterMs: 60_000 });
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
