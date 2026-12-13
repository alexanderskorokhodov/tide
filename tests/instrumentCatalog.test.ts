// Instrument catalog (ADR-0018): one list load, local filtering per keystroke, remote search only
// for what the list cannot answer; same openability rules as the remote search.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compactCatalog } from '../server/twelveDataAdapter';
import { TwelveDataSource, catalogMatches, type TdCatalogPayload } from '../src/data/twelveDataSource';
import { InstrumentIndex } from '../src/sdk/components/instrumentIndex';
import { ianaZone } from '../src/platform/zone';

const payload: TdCatalogPayload = {
  v: 1,
  fetchedAt: 1,
  listings: [
    ['NVDA', 'NVIDIA Corporation', 'NASDAQ', 'XNGS', 'USD', 'Common Stock'],
    ['NVDA', 'NVIDIA Corporation', 'IEX', 'IEXG', 'USD', 'Common Stock'],
    ['TSLA', 'Tesla, Inc.', 'NASDAQ', 'XNGS', 'USD', 'Common Stock'],
    ['SPY', 'SPDR S&P 500 ETF Trust', 'NYSE', 'ARCX', 'USD', 'ETF'],
    ['NVDL', 'GraniteShares 2x Long NVDA Daily ETF', 'NASDAQ', 'XNMS', 'USD', 'ETF'],
    ['FOO', 'Foo Holdings', 'LSE', 'XLON', 'GBP', 'Common Stock'], // not a US venue: not in the US list
  ],
  crypto: [
    ['BTC/USD', 'Bitcoin', 'US Dollar'],
    ['BTC/EUR', 'Bitcoin', 'Euro'],
  ],
  forex: [['EUR/USD', 'Euro', 'US Dollar']],
  missing: [],
};

describe('server: provider lists → compact catalog', () => {
  it('keeps exchange listings, drops OTC venues and duplicates, reports missing lists', () => {
    const c = compactCatalog(
      {
        stocks: [
          { symbol: 'AAPL', name: 'Apple Inc', exchange: 'NASDAQ', mic_code: 'XNGS', currency: 'USD', type: 'Common Stock' },
          { symbol: 'AAPL', name: 'Apple Inc', exchange: 'NASDAQ', mic_code: 'XNGS', currency: 'USD', type: 'Common Stock' },
          { symbol: 'AABB', name: 'Asia Broadband', exchange: 'OTC', mic_code: 'PINX', currency: 'USD', type: 'Common Stock' },
        ],
        etf: [{ symbol: 'SPY', name: 'SPDR S&P 500', exchange: 'NYSE', mic_code: 'ARCX', currency: 'USD' }],
        crypto: [{ symbol: 'BTC/USD', currency_base: 'Bitcoin', currency_quote: 'US Dollar' }],
        forex: null,
      },
      7,
    );
    expect(c).toEqual({
      v: 1,
      fetchedAt: 7,
      listings: [
        ['AAPL', 'Apple Inc', 'NASDAQ', 'XNGS', 'USD', 'Common Stock'],
        ['SPY', 'SPDR S&P 500', 'NYSE', 'ARCX', 'USD', 'ETF'],
      ],
      crypto: [['BTC/USD', 'Bitcoin', 'US Dollar']],
      forex: [],
      missing: ['forex'],
    });
  });
});

describe('catalog → matches (same rules as the remote search)', () => {
  const items = catalogMatches(payload);
  it('one row per US ticker (primary venue wins), crypto open, currency pairs closed with the reason', () => {
    expect(items.map((m) => [m.symbol, m.group, m.supported])).toEqual([
      ['NVDA', 'stocks', true],
      ['NVDL', 'funds', true],
      ['SPY', 'funds', true],
      ['TSLA', 'stocks', true],
      ['BTC/EUR', 'crypto', true],
      ['BTC/USD', 'crypto', true],
      ['EUR/USD', 'fx', false],
    ]);
    expect(items[0]).toMatchObject({ mic: 'XNGS', kind: 'equity', timezone: 'America/New_York' });
    expect(items.at(-1)).toMatchObject({ reasonCode: 'fx-calendar' });
  });
});

describe('local search over the catalog', () => {
  const index = new InstrumentIndex(catalogMatches(payload));

  it('exact ticker first, then ticker prefix, then name words', () => {
    expect(index.search('nvd').matches.map((m) => m.symbol)).toEqual(['NVDA', 'NVDL']);
    expect(index.search('NVDA').matches[0].symbol).toBe('NVDA');
    expect(index.search('tesla').matches.map((m) => m.symbol)).toEqual(['TSLA']);
    expect(index.search('s&p').matches.map((m) => m.symbol)).toEqual(['SPY']);
    expect(index.search('bitcoin us').matches.map((m) => m.symbol)).toEqual(['BTC/USD']);
  });

  it('chartable rows come before closed ones', () => {
    expect(index.search('usd').matches.map((m) => [m.symbol, m.supported])).toEqual([
      ['BTC/USD', true],
      ['EUR/USD', false],
    ]);
  });

  it('remote search only when the list cannot answer (nothing chartable, or the list is incomplete)', () => {
    expect(index.search('nvda').needsRemote).toBe(false);
    expect(index.search('toyota').needsRemote).toBe(true); // not in the US list → ask the provider
    expect(index.search('eur/usd').needsRemote).toBe(true); // only a closed row locally
    expect(new InstrumentIndex(catalogMatches(payload), false).search('nvda').needsRemote).toBe(true);
  });

  it('browsing: groups in order, chartable kinds first, USD crypto pairs first', () => {
    const b = index.browse(5);
    expect(b.map((g) => [g.group, g.total])).toEqual([
      ['stocks', 2],
      ['funds', 2],
      ['crypto', 2],
      ['fx', 1],
    ]);
    expect(b[2].items[0].symbol).toBe('BTC/USD');
  });
});

describe('source: the list is loaded once, filtering never calls the network', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('one /api/td/catalog request for many opens; no key or provider URL in the request', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const src = new TwelveDataSource(ianaZone);
    const a = await src.instrumentCatalog(new AbortController().signal);
    const b = await src.instrumentCatalog(new AbortController().signal);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe('/api/td/catalog');
    expect(a.items).toBe(b.items);
    expect(a.complete).toBe(true);
    const index = new InstrumentIndex(a.items);
    for (const q of ['n', 'nv', 'nvd', 'nvda']) index.search(q);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a failed load is retried on the next open (quota), not cached', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'error', code: 429, reason: 'quota', retryAfterMs: 1000 }), { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(payload), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const src = new TwelveDataSource(ianaZone);
    await expect(src.instrumentCatalog(new AbortController().signal)).rejects.toMatchObject({ kind: 'rate_limit' });
    await Promise.resolve();
    const c = await src.instrumentCatalog(new AbortController().signal);
    expect(c.items.length).toBe(7);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
