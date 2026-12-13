/**
 * Presentation layer: technical data-runtime state → semantic market-data status (ADR-0017).
 * Pure projection: the inputs are the runtime's own states, unchanged.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_STALE_AFTER_MS, presentMarketDataStatus, sameStatus, type MarketDataStatusInput } from '../src/view/dataStatus';

const NOW = 1_800_000_000_000;
const base: MarketDataStatusInput = {
  hasSource: true,
  sourceLive: true,
  hasBars: true,
  transport: 'open',
  data: 'forming',
  market: 'open',
  asOf: NOW - 1_000,
  lastUpdateAt: NOW - 1_000,
  streamOpenedAt: NOW - 60_000,
  now: NOW,
  staleAfterMs: DEFAULT_STALE_AFTER_MS,
};
const kind = (p: Partial<MarketDataStatusInput>) => presentMarketDataStatus({ ...base, ...p }).kind;

describe('presentMarketDataStatus', () => {
  it('Live only while prices keep arriving on an open stream', () => {
    const v = presentMarketDataStatus(base);
    expect(v).toMatchObject({ kind: 'live', tone: 'ok', asOf: NOW - 1_000, canRetry: false });
    expect(v.reasons).toContain('forming');
  });

  it('never claims Live before the first price arrived', () => {
    expect(kind({ lastUpdateAt: null })).toBe('connecting');
  });

  it('Delayed when an open market goes silent longer than the threshold', () => {
    const v = presentMarketDataStatus({ ...base, lastUpdateAt: NOW - DEFAULT_STALE_AFTER_MS - 1, streamOpenedAt: NOW - 600_000 });
    expect(v.kind).toBe('delayed');
    expect(v.reasons).toContain('no-recent-updates');
    // silence is measured from the latest (re)open, not from an old tick before a reconnect
    expect(kind({ lastUpdateAt: NOW - 600_000, streamOpenedAt: NOW - 5_000 })).toBe('live');
    // an unknown session is not a reason to accuse the stream of being late
    expect(kind({ market: 'unknown', lastUpdateAt: NOW - 600_000 })).toBe('live');
  });

  it('Delayed with an explicit reason when there is no stream or the bars come from cache', () => {
    expect(presentMarketDataStatus({ ...base, sourceLive: false, transport: 'closed' }).reasons).toContain('no-stream');
    expect(presentMarketDataStatus({ ...base, transport: 'auth_error' }).kind).toBe('delayed');
    const cached = presentMarketDataStatus({ ...base, data: 'cached' });
    expect(cached).toMatchObject({ kind: 'delayed', asOf: base.asOf });
    expect(cached.reasons).toContain('cached');
  });

  it('Connecting (not Delayed) while the first subscription is being set up', () => {
    expect(kind({ transport: 'idle', data: 'history' })).toBe('connecting');
    expect(kind({ transport: 'connecting' })).toBe('connecting');
  });

  it('Market closed keeps the as-of of the last data', () => {
    expect(presentMarketDataStatus({ ...base, market: 'closed', data: 'market_closed' })).toMatchObject({ kind: 'closed', tone: 'neutral', asOf: base.asOf });
    expect(kind({ market: 'unknown', data: 'market_closed' })).toBe('closed');
  });

  it('Reconnecting / Offline win over the session state and offer a retry', () => {
    expect(presentMarketDataStatus({ ...base, transport: 'retrying', market: 'closed' })).toMatchObject({ kind: 'reconnecting', canRetry: true });
    expect(presentMarketDataStatus({ ...base, transport: 'offline' })).toMatchObject({ kind: 'offline', tone: 'error', canRetry: true });
  });

  it('Partial data when official history could not confirm the shown bars', () => {
    const v = presentMarketDataStatus({ ...base, data: 'partial', market: 'closed' });
    expect(v).toMatchObject({ kind: 'partial', tone: 'warn' });
    expect(v.reasons).toContain('reconcile-failed');
    expect(kind({ data: 'error' })).toBe('partial');
  });

  it('nothing to show: Loading / Unavailable / Offline', () => {
    expect(kind({ hasBars: false, data: 'loading' })).toBe('loading');
    expect(presentMarketDataStatus({ ...base, hasBars: false, data: 'error' })).toMatchObject({ kind: 'unavailable', canRetry: true });
    expect(kind({ hasBars: false, data: 'loading', transport: 'offline' })).toBe('offline');
  });

  it('manual ingestion: the host owns freshness, Tide claims neither Live nor Delayed', () => {
    expect(kind({ hasSource: false })).toBe('host');
    expect(kind({ hasSource: false, hasBars: false })).toBe('loading');
  });

  it('does not change its inputs (projection only)', () => {
    const input = { ...base };
    const frozen = Object.freeze({ ...input });
    presentMarketDataStatus(frozen);
    expect(frozen).toEqual(input);
  });

  it('sameStatus compares the rendered headline', () => {
    const a = presentMarketDataStatus(base);
    expect(sameStatus(null, a)).toBe(false);
    expect(sameStatus(a, presentMarketDataStatus({ ...base }))).toBe(true);
    expect(sameStatus(a, presentMarketDataStatus({ ...base, asOf: NOW }))).toBe(false);
  });
});
