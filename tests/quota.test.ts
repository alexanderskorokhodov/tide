import { describe, expect, it } from 'vitest';
import { createRestClient } from '../server/twelveDataAdapter';
import { classifyTdError } from '../src/data/twelveDataSource';

const answer = (body: unknown, used: number, left: number, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'api-credits-used': String(used), 'api-credits-left': String(left) } });

describe('Twelve Data quota client (server adapter, no network)', () => {
  it('learns the plan limit from response headers without an /api_usage call', async () => {
    const urls: string[] = [];
    const rest = createRestClient({ limit: null, fetch: (async (u: string) => (urls.push(u), answer({ values: [] }, 1, 609))) as typeof fetch });
    expect(rest.usage().learnedFrom).toBe('assumed');
    await rest('a', 1000, 'https://x/time_series?a', 'KEY');
    expect(urls.some((u) => u.includes('api_usage'))).toBe(false);
    expect(rest.usage()).toMatchObject({ creditsPerMinute: 610, learnedFrom: 'headers', last: { used: 1, left: 609 } });
  });

  it('coalesces identical requests and serves repeats from cache', async () => {
    let calls = 0;
    const rest = createRestClient({ limit: 100, fetch: (async () => (calls++, answer({ values: [] }, calls, 99))) as typeof fetch });
    await Promise.all([rest('k', 60_000, 'u', 'K'), rest('k', 60_000, 'u', 'K')]);
    await rest('k', 60_000, 'u', 'K');
    expect(calls).toBe(1);
    expect(rest.usage()).toMatchObject({ coalesced: 1, cacheHits: 1 });
  });

  it('interactive requests go before queued background ones', async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const rest = createRestClient({
      limit: 2,
      fetch: (async (u: string) => {
        order.push(u);
        if (u === 'first') await gate;
        return answer({ values: [] }, 0, 2);
      }) as typeof fetch,
    });
    // budget 2: first call takes one credit, the reserve keeps background waiting, interactive goes
    const a = rest('first', 0, 'first', 'K', 1, 'interactive');
    const b = rest('bg', 0, 'bg', 'K', 1, 'background');
    const c = rest('fg', 0, 'fg', 'K', 1, 'interactive');
    release();
    await Promise.all([a, c]);
    expect(order.indexOf('fg')).toBeGreaterThan(-1);
    expect(order.indexOf('bg')).toBe(-1); // still waiting for spare quota
    void b;
  });

  it('marks and caches plan restrictions; upstream 429 becomes a quota answer with a retry time', async () => {
    let calls = 0;
    const rest = createRestClient({
      limit: 100,
      fetch: (async (u: string) => {
        calls++;
        return u === 'plan' ? answer({ status: 'error', code: 403, message: 'available exclusively with Ultra plan' }, 1, 99) : answer({ status: 'error', code: 429, message: 'run out of credits' }, 100, 0);
      }) as typeof fetch,
    });
    const p1 = await rest('plan', 1000, 'plan', 'K', 1, 'background', 'analyst');
    const p2 = await rest('plan', 1000, 'plan', 'K', 1, 'background', 'analyst');
    expect(JSON.parse(p1.body).reason).toBe('plan');
    expect(p2).toBe(p1);
    expect(calls).toBe(1);
    expect(rest.usage().planRestricted[0].endpoint).toBe('analyst');
    const q = await rest('q', 1000, 'quota', 'K');
    expect(q.status).toBe(429);
    expect(JSON.parse(q.body)).toMatchObject({ reason: 'quota' });
    expect(JSON.parse(q.body).retryAfterMs).toBeGreaterThan(0);
  });
});

describe('classifyTdError → user-facing messages', () => {
  it('never leaks provider text or credit numbers', () => {
    const quota = classifyTdError(429, { status: 'error', code: 429, reason: 'quota', retryAfterMs: 12_000, message: 'You have run out of API credits (8/8)' });
    expect(quota?.kind).toBe('rate_limit');
    expect(quota?.retryAfterMs).toBe(12_000);
    expect(quota?.message).not.toMatch(/credit|8/);
    expect(classifyTdError(200, { status: 'error', code: 403, message: 'Grow plan' })?.message).toBe('Not available on the current plan');
    expect(classifyTdError(200, { status: 'error', code: 401, message: 'apikey invalid' })?.kind).toBe('auth');
    expect(classifyTdError(200, { status: 'ok' })).toBeNull();
  });
});
