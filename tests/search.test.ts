import { afterEach, describe, expect, it, vi } from 'vitest';
import { TwelveDataSource, searchMatches } from '../src/data/twelveDataSource';
import { CRYPTO_24X7, XNYS } from '../src/data/calendars';
import { ianaZone } from '../src/platform/zone';

const row = (symbol: string, mic: string, tz: string, type = 'Common Stock', extra: Record<string, string> = {}) => ({
  symbol,
  instrument_name: `${symbol} Inc.`,
  exchange: extra.exchange ?? mic,
  mic_code: mic,
  exchange_timezone: tz,
  instrument_type: type,
  country: extra.country ?? '',
  currency: extra.currency ?? 'USD',
});

describe('instrument search (Twelve Data /symbol_search → matches)', () => {
  it('US listings and crypto open; other exchanges are listed closed with the reason', () => {
    const m = searchMatches(
      [
        row('4NVDA', 'XMIL', 'Europe/Rome', 'Common Stock', { exchange: 'MTA', currency: 'EUR' }),
        row('NVDA', 'XNGS', 'America/New_York', 'Common Stock', { exchange: 'NASDAQ' }),
        { symbol: 'EUR/USD', instrument_name: 'Euro / US Dollar', exchange: 'PHYSICAL CURRENCY', mic_code: 'PHYSICAL_CURRENCY', exchange_timezone: 'Australia/Sydney', instrument_type: 'Physical Currency' },
        { symbol: 'ETH/USD', instrument_name: 'Ethereum US Dollar', exchange: 'Binance', mic_code: 'DIGITAL_CURRENCY', exchange_timezone: 'UTC', instrument_type: 'Digital Currency' },
      ],
      'nvda',
    );
    expect(m.map((x) => [x.symbol, x.supported])).toEqual([
      ['NVDA', true], // exact ticker first among the openable
      ['ETH/USD', true],
      ['4NVDA', false],
      ['EUR/USD', false],
    ]);
    expect(m[0]).toMatchObject({ kind: 'equity', mic: 'XNGS', timezone: 'America/New_York', exchange: 'NASDAQ' });
    expect(m[1]).toMatchObject({ kind: 'crypto', timezone: 'UTC', currency: 'USD' });
    expect(m[1].mic).toBeUndefined(); // crypto: the aggregate quote, no venue code
    expect(m[2].reason).toMatch(/session calendar for exchange MTA/);
    expect(m[2].reasonCode).toBe('exchange-calendar');
    expect(m[3].reason).toMatch(/24\/5/);
  });

  it('one row per ticker: the primary US venue wins over IEX; one aggregate row per crypto pair', () => {
    const m = searchMatches(
      [
        row('ETH', 'IEXG', 'America/New_York', 'ETF', { exchange: 'IEX' }),
        row('ETH', 'ARCX', 'America/New_York', 'ETF', { exchange: 'NYSE' }),
        { symbol: 'ETH/KRW', exchange: 'Bithumb', mic_code: 'DIGITAL_CURRENCY', exchange_timezone: 'UTC', instrument_type: 'Digital Currency' },
        { symbol: 'ETH/KRW', exchange: 'Coinone', mic_code: 'DIGITAL_CURRENCY', exchange_timezone: 'UTC', instrument_type: 'Digital Currency' },
      ],
      'eth',
    );
    expect(m.map((x) => [x.symbol, x.mic ?? null])).toEqual([
      ['ETH', 'ARCX'],
      ['ETH/KRW', null],
    ]);
    expect(m[0].kind).toBe('other'); // a fund: no company events asked
  });

  it('instrument types map to kinds that decide which events are asked', () => {
    const kinds = searchMatches(
      [row('O', 'XNYS', 'America/New_York', 'REIT'), row('BABA', 'XNYS', 'America/New_York', 'American Depositary Receipt'), row('SPX', 'XNYS', 'America/New_York', 'Index'), row('W', 'XNYS', 'America/New_York', 'Warrant')],
      'x',
    ).map((x) => [x.symbol, x.kind]);
    expect(kinds).toEqual([
      ['O', 'equity'],
      ['BABA', 'equity'],
      ['SPX', 'index'],
      ['W', 'other'],
    ]);
  });
});

describe('found instruments in the source', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('remembered listing: its calendar, and its exchange code on every history and event request', async () => {
    const td = new TwelveDataSource(ianaZone);
    td.rememberInstrument({ symbol: 'TSLA', name: 'Tesla, Inc.', exchange: 'NASDAQ', currency: 'USD', timezone: 'America/New_York', kind: 'equity', mic: 'XNGS' });
    td.rememberInstrument({ symbol: 'ETH/USD', name: 'Ethereum', exchange: 'Crypto', currency: 'USD', timezone: 'UTC', kind: 'crypto' });
    expect(td.calendar('TSLA')).toBe(XNYS);
    expect(td.calendar('ETH/USD')).toBe(CRYPTO_24X7);
    const urls: string[] = [];
    globalThis.fetch = vi.fn(async (u: string) => {
      urls.push(u);
      return new Response(JSON.stringify({ status: 'ok', values: [], dividends: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    await td.loadHistory({ symbol: 'TSLA', interval: '1day', limit: 10 }, new AbortController().signal).catch(() => undefined);
    await td.loadEvents('TSLA', new AbortController().signal, ['dividend']);
    expect(urls.length).toBe(2);
    expect(urls.every((u) => new URL(u, 'http://x').searchParams.get('mic_code') === 'XNGS')).toBe(true);
  });

  it('resolve: a saved symbol is found again by exact ticker among openable listings', async () => {
    const td = new TwelveDataSource(ianaZone);
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ status: 'ok', data: [row('0R0X', 'XLON', 'Europe/London'), row('TSLA', 'XNGS', 'America/New_York', 'Common Stock', { exchange: 'NASDAQ' })] }), { status: 200 }),
    ) as unknown as typeof fetch;
    const inst = await td.resolveInstrument('TSLA', new AbortController().signal);
    expect(inst).toMatchObject({ symbol: 'TSLA', mic: 'XNGS', kind: 'equity' });
    expect(inst && 'supported' in inst).toBe(false);
    expect(await td.resolveInstrument('0R0X', new AbortController().signal)).toBeNull(); // no calendar for LSE
  });
});
