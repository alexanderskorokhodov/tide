/**
 * Twelve Data mode (optional). Talks ONLY to the local adapter (/api/td/*); the key stays
 * in the server environment. Prices from the stream are observations, not OHLC candles:
 * the chart builds provisional bars and reconciles them with /time_series.
 *
 * STATUS: REST history and /earnings verified against the live API on 2026-12-13 (weekend: no stream ticks for equities).
 */
import type { Bar, EventType, Instrument, MarketEvent, QuarterStatement, ZoneRules } from '../core/shared';
import { INTERVALS, isReceiptInterval } from '../core/shared';
import type { CalendarSpec } from '../core/market-data';
import { dateKey, isoDate, localDateKey } from '../core/shared';
import { SessionCalendar } from '../core/market-data';
import { closeInstant } from '../core/market-data';
import { DataError, type DataSource, type EventsResponse, type InstrumentCatalog, type InstrumentGroup, type InstrumentMatch, type HistoryRequest, type HistoryResponse, type SourceCapabilities, type StreamMessage } from './source';
import { XNYS, CRYPTO_24X7 } from './calendars';

// English fallback texts. The SDK shows localized text by DataError.kind (ADR-0016); engineering
// detail (status codes, the provider's own text, credit numbers) goes to diagnostics, never here.
const AUTH_MESSAGE = 'Data source unavailable';
const PLAN_MESSAGE = 'Not available on the current plan';
const QUOTA_MESSAGE = 'Data temporarily unavailable — loading will resume automatically';

type TdError = { status?: string; message?: string; code?: number; reason?: string; retryAfterMs?: number };

/** Adapter/provider error answer → typed DataError (null = not an error). */
export function classifyTdError(httpStatus: number, body: TdError | null): DataError | null {
  const code = body?.code ?? httpStatus;
  const isErr = httpStatus !== 200 || body?.status === 'error';
  if (!isErr) return null;
  if (body?.reason === 'quota' || code === 429) return new DataError('rate_limit', QUOTA_MESSAGE, Number.isFinite(body?.retryAfterMs) ? body!.retryAfterMs! : null);
  if (body?.reason === 'plan' || code === 403) return new DataError('entitlement', PLAN_MESSAGE);
  if (code === 401) return new DataError('auth', AUTH_MESSAGE);
  if (code === 404) return new DataError('not_found', 'Instrument not found at the data source');
  if (code >= 500) return new DataError('network', 'The data source is not responding');
  return new DataError('provider', 'The data source returned an error');
}


/** Provider number (may arrive as a string or null) → finite number or null; never 0 for missing. */
function num(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

const INSTRUMENTS: Instrument[] = [
  { symbol: 'AAPL', name: 'Apple Inc.', exchange: 'NASDAQ', currency: 'USD', timezone: 'America/New_York', kind: 'equity' },
  { symbol: 'MSFT', name: 'Microsoft Corp.', exchange: 'NASDAQ', currency: 'USD', timezone: 'America/New_York', kind: 'equity' },
  { symbol: 'SPY', name: 'SPDR S&P 500 ETF', exchange: 'NYSE ARCA', currency: 'USD', timezone: 'America/New_York', kind: 'other' },
  { symbol: 'BTC/USD', name: 'Bitcoin / US Dollar', exchange: 'Crypto', currency: 'USD', timezone: 'UTC', kind: 'crypto' },
];

/** US exchanges that follow the NYSE session calendar (MIC codes as Twelve Data reports them). */
const US_MICS = new Set(['XNYS', 'XNAS', 'XNGS', 'XNCM', 'XNMS', 'ARCX', 'BATS', 'BATY', 'EDGA', 'EDGX', 'XASE', 'IEXG', 'XCBO']);
/** Listings preferred when one ticker has several US venues: the primary market first. */
const MIC_RANK: Record<string, number> = { XNGS: 0, XNMS: 0, XNCM: 0, XNAS: 0, XNYS: 0, ARCX: 1, XASE: 1, BATS: 2, BATY: 2, EDGA: 2, EDGX: 2, XCBO: 2, IEXG: 3 };

interface TdSearchRow {
  symbol: string;
  instrument_name?: string;
  exchange?: string;
  mic_code?: string;
  exchange_timezone?: string;
  instrument_type?: string;
  country?: string;
  currency?: string;
}

function kindOf(type: string): Instrument['kind'] {
  if (type === 'Digital Currency') return 'crypto';
  if (type === 'Index') return 'index';
  // companies: their dividends, splits, earnings, insiders and ratings exist
  if (/common stock|reit|depositary receipt|preferred stock|limited partnership/i.test(type)) return 'equity';
  return 'other';
}

/**
 * Twelve Data /symbol_search rows → matches, best first. Openable: crypto pairs (24/7 calendar) and
 * US listings (NYSE calendar). Other exchanges and currency pairs are listed but closed, with the
 * reason: the prototype has no session calendar for them and does not invent one. One row per
 * ticker among the openable ones (primary US venue wins; crypto pairs are the aggregate quote).
 */
export function searchMatches(rows: readonly TdSearchRow[], query: string): InstrumentMatch[] {
  const q = query.trim().toUpperCase();
  const out: InstrumentMatch[] = [];
  const openable = new Map<string, InstrumentMatch>();
  for (const r of rows) {
    if (!r?.symbol) continue;
    const type = r.instrument_type ?? '';
    const kind = kindOf(type);
    const base = { symbol: r.symbol, name: r.instrument_name ?? r.symbol, exchange: r.exchange ?? '', type, country: r.country ?? '' };
    if (kind === 'crypto') {
      const m: InstrumentMatch = { ...base, exchange: 'Crypto', currency: r.symbol.split('/')[1] ?? '', timezone: 'UTC', kind, supported: true, group: 'crypto' };
      if (!openable.has(m.symbol)) openable.set(m.symbol, m);
      continue;
    }
    const us = !!r.mic_code && US_MICS.has(r.mic_code) && r.exchange_timezone === 'America/New_York';
    if (us) {
      const m: InstrumentMatch = { ...base, currency: r.currency || 'USD', timezone: 'America/New_York', kind, mic: r.mic_code, supported: true, group: groupOf(kind, type) };
      const had = openable.get(m.symbol);
      if (!had || (MIC_RANK[m.mic!] ?? 9) < (MIC_RANK[had.mic ?? ''] ?? 9)) openable.set(m.symbol, m);
      continue;
    }
    out.push({
      ...base,
      currency: r.currency ?? '',
      timezone: r.exchange_timezone ?? '',
      kind,
      mic: r.mic_code,
      supported: false,
      reason: type === 'Physical Currency' ? 'currency pairs: no 24/5 session calendar in the prototype' : `no session calendar for exchange ${r.exchange ?? '?'} in the prototype`,
      reasonCode: type === 'Physical Currency' ? 'fx-calendar' : 'exchange-calendar',
      group: groupOf(kind, type),
    });
  }
  const score = (m: InstrumentMatch) => (m.symbol.toUpperCase() === q ? 0 : m.symbol.toUpperCase().startsWith(q) ? 1 : 2);
  const open = [...openable.values()].sort((a, b) => score(a) - score(b));
  return [...open, ...out.sort((a, b) => score(a) - score(b))];
}

function groupOf(kind: Instrument['kind'], type: string): InstrumentGroup {
  if (kind === 'crypto') return 'crypto';
  if (type === 'Physical Currency') return 'fx';
  if (kind === 'equity') return 'stocks';
  if (/^(etf|exchange-traded note|trust)$/i.test(type)) return 'funds';
  return 'other';
}

/** Wire format of /api/td/catalog (see server/twelveDataAdapter.ts `CatalogPayload`). */
export interface TdCatalogPayload {
  v: 1;
  fetchedAt: number;
  /** [symbol, name, exchange, mic, currency, type] */
  listings: [string, string, string, string, string, string][];
  /** [symbol, base name, quote name] */
  crypto: [string, string, string][];
  forex: [string, string, string][];
  missing: string[];
}

/**
 * Catalog payload → matches with the SAME openability rules as `searchMatches`: US listings
 * (one row per ticker, primary venue wins) and crypto pairs open; currency pairs are listed
 * closed with the reason. Order: by group, then symbol (the SDK ranks per query).
 */
export function catalogMatches(p: TdCatalogPayload): InstrumentMatch[] {
  const us = new Map<string, InstrumentMatch>();
  for (const [symbol, name, exchange, mic, currency, type] of p.listings ?? []) {
    if (!symbol || !US_MICS.has(mic)) continue;
    const kind = kindOf(type);
    const m: InstrumentMatch = { symbol, name, exchange, type, country: 'United States', currency: currency || 'USD', timezone: 'America/New_York', kind, mic, supported: true, group: groupOf(kind, type) };
    const had = us.get(symbol);
    if (!had || (MIC_RANK[mic] ?? 9) < (MIC_RANK[had.mic ?? ''] ?? 9)) us.set(symbol, m);
  }
  const crypto: InstrumentMatch[] = (p.crypto ?? []).map(([symbol, base, quote]) => ({
    symbol,
    name: base && quote ? `${base} / ${quote}` : symbol,
    exchange: 'Crypto',
    type: 'Digital Currency',
    country: '',
    currency: symbol.split('/')[1] ?? '',
    timezone: 'UTC',
    kind: 'crypto',
    supported: true,
    group: 'crypto',
  }));
  const fx: InstrumentMatch[] = (p.forex ?? []).map(([symbol, base, quote]) => ({
    symbol,
    name: base && quote ? `${base} / ${quote}` : symbol,
    exchange: 'Forex',
    type: 'Physical Currency',
    country: '',
    currency: symbol.split('/')[1] ?? '',
    timezone: '',
    kind: 'other',
    supported: false,
    reason: 'currency pairs: no 24/5 session calendar in the prototype',
    reasonCode: 'fx-calendar',
    group: 'fx',
  }));
  const bySym = (a: InstrumentMatch, b: InstrumentMatch) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0);
  return [...[...us.values()].sort(bySym), ...crypto.sort(bySym), ...fx.sort(bySym)];
}

export class TwelveDataSource implements DataSource {
  private subs = 0;
  /** Built-in instruments plus those found by search: their calendar, kind and exchange. */
  private readonly known = new Map<string, Instrument>(INSTRUMENTS.map((i) => [i.symbol, i]));

  /**
   * @param zoneOf time-zone rules for an IANA name, supplied by the composition root.
   * @param logo the provider's ORIGINAL logo files, served by the host (Twelve Data brand assets):
   *   `logoUrl` for light backgrounds, `logoUrlOnDark` for dark ones; without them the
   *   attribution shows the name as text.
   */
  constructor(
    private readonly zoneOf: (tz: string) => ZoneRules,
    private readonly logo: { logoUrl?: string; logoUrlOnDark?: string } = {},
  ) {}

  private sessionCalendar(symbol: string): SessionCalendar {
    const spec = this.calendar(symbol);
    return new SessionCalendar(spec, this.zoneOf(spec.timezone));
  }

  static async available(): Promise<{ available: boolean; reason?: string }> {
    try {
      const r = await fetch('/api/td/capabilities');
      return (await r.json()) as { available: boolean; reason?: string };
    } catch (e) {
      return { available: false, reason: (e as Error).message };
    }
  }

  capabilities(): SourceCapabilities {
    return {
      id: 'twelvedata',
      label: 'Twelve Data',
      // receipt intervals (ADR-0015) are formed by the SDK from the stream, not offered as history
      intervals: INTERVALS.filter((i) => !isReceiptInterval(i)),
      live: true,
      events: true,
      attribution: 'Data: Twelve Data. Live candles are aggregated locally from price events (provisional).',
      note: 'Price stream → local provisional candles; verified against the live API on 2026-12-13',
      brand: {
        name: 'Twelve Data',
        href: 'https://twelvedata.com',
        ...(this.logo.logoUrl ? { logoUrl: this.logo.logoUrl } : {}),
        ...(this.logo.logoUrlOnDark ? { logoUrlOnDark: this.logo.logoUrlOnDark } : {}),
      },
    };
  }

  async instruments(): Promise<Instrument[]> {
    return INSTRUMENTS;
  }

  calendar(symbol: string): CalendarSpec {
    const inst = this.known.get(symbol);
    if (inst) return inst.kind === 'crypto' ? CRYPTO_24X7 : XNYS;
    return symbol.includes('/') ? CRYPTO_24X7 : XNYS;
  }

  /** One catalog load per source (the adapter caches it a day, the browser HTTP cache 6 h). */
  private catalogLoad: Promise<InstrumentCatalog> | null = null;

  instrumentCatalog(signal: AbortSignal): Promise<InstrumentCatalog> {
    // the shared load is not tied to one caller's signal: a closed panel must not cancel it for the next
    if (!this.catalogLoad) {
      this.catalogLoad = (async () => {
        const r = await fetch('/api/td/catalog').catch((e: Error) => {
          throw new DataError('network', e.message || 'No connection');
        });
        const body = (await r.json().catch(() => null)) as (TdCatalogPayload & TdError) | null;
        const err = classifyTdError(r.status, body);
        if (err) throw err;
        if (!body || body.v !== 1) throw new DataError('provider', 'The data source returned an error');
        return { items: catalogMatches(body), fetchedAt: body.fetchedAt, complete: !body.missing?.length };
      })();
      // a failed load may be tried again later (quota, network); a good one is kept for the page's life
      this.catalogLoad.catch(() => (this.catalogLoad = null));
    }
    const load = this.catalogLoad;
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new DataError('aborted', 'aborted'));
      const onAbort = () => reject(new DataError('aborted', 'aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      load.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }

  async searchInstruments(query: string, signal: AbortSignal): Promise<InstrumentMatch[]> {
    const r = await fetch(`/api/td/symbol_search?${new URLSearchParams({ q: query.trim() })}`, { signal }).catch((e: Error) => {
      throw new DataError(e.name === 'AbortError' ? 'aborted' : 'network', e.name === 'AbortError' ? 'aborted' : 'No connection');
    });
    const body = (await r.json().catch(() => null)) as ({ data?: TdSearchRow[] } & TdError) | null;
    const err = classifyTdError(r.status, body);
    if (err) throw err;
    return searchMatches(body?.data ?? [], query);
  }

  async resolveInstrument(symbol: string, signal: AbortSignal): Promise<Instrument | null> {
    const known = this.known.get(symbol);
    if (known) return known;
    const hit = (await this.searchInstruments(symbol, signal)).find((m) => m.supported && m.symbol === symbol);
    if (!hit) return null;
    const { supported: _s, reason: _r, ...inst } = hit;
    this.rememberInstrument(inst);
    return inst;
  }

  rememberInstrument(instrument: Instrument): void {
    if (!this.known.has(instrument.symbol)) this.known.set(instrument.symbol, instrument);
  }

  now(): number {
    return Date.now();
  }

  activeSubscriptions(): number {
    return this.subs;
  }

  async loadHistory(req: HistoryRequest, signal: AbortSignal): Promise<HistoryResponse> {
    const q = new URLSearchParams({ symbol: req.symbol, interval: req.interval, outputsize: String(req.limit) });
    const mic = this.known.get(req.symbol)?.mic;
    if (mic) q.set('mic_code', mic);
    if (req.priority === 'background') q.set('priority', 'background');
    const daily = req.interval === '1day' || req.interval === '1week';
    const fmt = (t: number) => (daily ? isoDate(t) : new Date(t).toISOString().slice(0, 19).replace('T', ' '));
    if (req.endBefore !== undefined) q.set('end_date', fmt(req.endBefore - (daily ? 86400000 : 1000)));
    if (req.range) {
      q.set('start_date', fmt(req.range.from));
      if (req.range.to < Number.MAX_SAFE_INTEGER) q.set('end_date', fmt(req.range.to));
    }
    const r = await fetch(`/api/td/time_series?${q}`, { signal }).catch((e: Error) => {
      throw new DataError(e.name === 'AbortError' ? 'aborted' : 'network', e.name === 'AbortError' ? 'aborted' : 'No connection');
    });
    const body = (await r.json().catch(() => null)) as (TdError & { values?: { datetime: string; open: string; high: string; low: string; close: string; volume?: string }[] }) | null;
    // "no data" for a page that ends before a key = no older history; for an explicit range it only
    // says that range is empty (a closed market or a provider gap — the calendar decides, ADR-0018)
    if (body?.status === 'error' && body.code === 400 && /no data/i.test(body.message ?? '')) return { bars: [], earliestReached: !req.range, fetchedAt: Date.now(), asOf: Date.now(), provenance: 'twelvedata' };
    const err = classifyTdError(r.status, body);
    if (err) throw err;
    if (!body) throw new DataError('provider', 'The data source returned an error');
    const bars: Bar[] = (body.values ?? []).map((v) => ({
      t: daily ? dateKey(v.datetime.slice(0, 10)) : Date.parse(`${v.datetime.replace(' ', 'T')}Z`),
      o: Number(v.open),
      h: Number(v.high),
      l: Number(v.low),
      c: Number(v.close),
      v: v.volume === undefined || v.volume === '' ? null : Number(v.volume),
    }));
    // provider order is not assumed (documented default is newest first)
    bars.sort((a, b) => a.t - b.t);
    // the newest bar is still forming only if its session/bucket has not closed yet
    const last = bars[bars.length - 1];
    if (last && !req.range) {
      const cal = this.sessionCalendar(req.symbol);
      if (closeInstant(last.t, req.interval, cal) > Date.now()) last.provisional = true;
    }
    return { bars, earliestReached: bars.length < req.limit && !req.range, fetchedAt: Date.now(), asOf: Date.now(), provenance: 'twelvedata' };
  }

  async loadEvents(symbol: string, signal: AbortSignal, types: readonly EventType[] = DEFAULT_EVENT_TYPES): Promise<EventsResponse> {
    const inst = this.known.get(symbol);
    // corporate events exist only for listed companies/funds: no provider call (no credits) for crypto
    if (inst?.kind === 'crypto') return { events: [], issues: [] };
    const company = inst?.kind === 'equity';
    const currencyOf = (b: Record<string, unknown>) => (b.meta as { currency?: string } | undefined)?.currency ?? inst?.currency ?? 'USD';
    const cal = this.sessionCalendar(symbol);
    const events: MarketEvent[] = [];
    const issues: EventsResponse['issues'] = [];
    const context: NonNullable<EventsResponse['context']> = {};
    const get = async (kind: string, extra: Record<string, string> = {}) => {
      // all types at once may not fit the plan's credits per minute: the server answers 429 with the
      // wait at once (it never queues events ahead of prices) and the job retries after that wait
      for (let attempt = 0; ; attempt++) {
        const r = await fetch(`/api/td/events?${new URLSearchParams({ kind, symbol, ...(inst?.mic ? { mic_code: inst.mic } : {}), ...extra })}`, { signal });
        const body = (await r.json()) as Record<string, unknown> & { status?: string; message?: string; code?: number };
        const wait = r.status === 429 || body.code === 429 ? Math.ceil(Number(body.retryAfterMs ?? 60_000) / 1000) : 0;
        if (!wait || attempt >= EVENT_RETRIES || wait > 130) return { r, body };
        await new Promise<void>((done, stop) => {
          const t = setTimeout(done, wait * 1000);
          signal.addEventListener('abort', () => (clearTimeout(t), stop(new DataError('aborted', 'aborted'))), { once: true });
        });
      }
    };
    const run = async (type: EventType, job: () => Promise<void>) => {
      try {
        await job();
      } catch (e) {
        if (e instanceof DataError && e.kind === 'aborted') throw e;
        if ((e as Error).name === 'AbortError') throw new DataError('aborted', 'aborted');
        issues.push({ type, reason: (e as Error).message, kind: e instanceof DataError ? e.kind : undefined });
      }
    };
    const fail = (r: Response, body: TdError, what: string): never => {
      void what;
      throw classifyTdError(r.status === 200 ? 400 : r.status, body) ?? new DataError('provider', 'The data source returned an error');
    };
    const want = new Set(types);
    const jobs: Promise<void>[] = [];

    if (want.has('earnings') && company)
      jobs.push(
        run('earnings', async () => {
          // revenue and the next-quarter consensus are context for the earnings cards; failures there are not fatal
          const side = Promise.all([
            get('income').then(({ r, body }) => {
              const rows = r.ok ? ((body.income_statement as TdIncome[] | undefined) ?? []) : null;
              context.statements = rows ? statements(rows) : null;
            }),
            Promise.all([get('earnings_estimate'), get('revenue_estimate')]).then(([e, v]) => {
              const eq = (e.body.earnings_estimate as TdEstimate[] | undefined)?.find((x) => x.period === 'current_quarter');
              const rq = (v.body.revenue_estimate as TdEstimate[] | undefined)?.find((x) => x.period === 'current_quarter');
              context.nextQuarter = eq || rq
                ? { fiscalDate: (eq ?? rq)!.date, epsAvg: num(eq?.avg_estimate), epsLow: num(eq?.low_estimate), epsHigh: num(eq?.high_estimate), analysts: num(eq?.number_of_analysts), revenueAvg: num(rq?.avg_estimate) }
                : null;
            }),
          ]).catch(() => undefined);
          const { r, body } = await get('earnings');
          if (body.status === 'error' && /no earning/i.test(body.message ?? '')) return;
          if (body.status === 'error' || !r.ok) fail(r, body, '/earnings');
          for (const e of (body.earnings as TdEarning[] | undefined) ?? [])
            events.push({
              id: `${symbol}:earnings:${e.date}`,
              symbol,
              type: 'earnings',
              date: e.date,
              timing: e.time === 'Pre Market' ? 'bmo' : e.time === 'After Hours' ? 'amc' : 'unknown',
              source: 'Twelve Data /earnings',
              figures: { epsActual: num(e.eps_actual), epsEstimate: num(e.eps_estimate), currency: currencyOf(body) },
            });
          await side;
        }),
      );
    if (want.has('dividend'))
      jobs.push(
        run('dividend', async () => {
          const { r, body } = await get('dividends');
          if (body.status === 'error' || !r.ok) fail(r, body, '/dividends');
          for (const d of (body.dividends as { ex_date: string; amount: number | string }[] | undefined) ?? []) {
            const amount = num(d.amount);
            if (amount === null || !ISO_DAY.test(d.ex_date)) continue;
            events.push({ id: `${symbol}:dividend:${d.ex_date}`, symbol, type: 'dividend', date: d.ex_date, timing: 'bmo', source: 'Twelve Data /dividends', details: { kind: 'dividend', amount, currency: currencyOf(body) } });
          }
        }),
      );
    if (want.has('split'))
      jobs.push(
        run('split', async () => {
          const { r, body } = await get('splits');
          if (body.status === 'error' || !r.ok) fail(r, body, '/splits');
          for (const d of (body.splits as { date: string; description: string; from_factor: number; to_factor: number }[] | undefined) ?? []) {
            const from = num(d.from_factor);
            const to = num(d.to_factor);
            if (!from || !to || !ISO_DAY.test(d.date)) continue;
            events.push({ id: `${symbol}:split:${d.date}`, symbol, type: 'split', date: d.date, timing: 'bmo', source: 'Twelve Data /splits', details: { kind: 'split', description: d.description, fromFactor: from, toFactor: to } });
          }
        }),
      );
    if (want.has('insider') && company)
      jobs.push(
        run('insider', async () => {
          const { r, body } = await get('insider');
          if (body.status === 'error' || !r.ok) fail(r, body, '/insider_transactions');
          events.push(...insiderEvents(symbol, (body.insider_transactions as TdInsider[] | undefined) ?? []));
        }),
      );
    if (want.has('analyst') && company)
      jobs.push(
        run('analyst', async () => {
          const { r, body } = await get('analyst');
          if (body.status === 'error' || !r.ok) fail(r, body, '/analyst_ratings/us_equities');
          events.push(...analystEvents(symbol, (body.ratings as TdRating[] | undefined) ?? []));
          // consensus price target and recommendation counts are snapshots (as of today), not dated events
          try {
            const [pt, rc] = await Promise.all([get('price_target'), get('recommendations')]);
            const p = pt.body.price_target as { high: number; median: number; low: number; average: number; currency?: string } | undefined;
            context.priceTarget = pt.r.ok && p ? { high: p.high, median: p.median, low: p.low, average: p.average, currency: p.currency ?? currencyOf(pt.body) } : null;
            const tr = rc.body.trends as Record<string, { strong_buy: number; buy: number; hold: number; sell: number; strong_sell: number }> | undefined;
            context.recommendations = rc.r.ok && tr
              ? Object.entries(tr).map(([month, x]) => ({ month, strongBuy: x.strong_buy, buy: x.buy, hold: x.hold, sell: x.sell, strongSell: x.strong_sell }))
              : null;
          } catch {
            context.priceTarget ??= null;
            context.recommendations ??= null;
          }
        }),
      );
    if (want.has('press') && company)
      jobs.push(
        run('press', async () => {
          const name = companyWord(inst?.name ?? symbol);
          for (let page = 1; page <= 3; page++) {
            const { r, body } = await get('press', { page: String(page) });
            if (body.status === 'error' || !r.ok) fail(r, body, '/press_releases');
            const rows = (body.press_releases as TdPress[] | undefined) ?? [];
            events.push(...pressEvents(symbol, name, rows, cal));
            if (rows.length < 10) break;
          }
        }),
      );
    if (want.has('filing') && company)
      jobs.push(
        run('filing', async () => {
          // the archive pages 10 filings at a time; the three report/material-event forms are asked separately
          for (const form of ['8-K', '10-Q', '10-K']) {
            const { r, body } = await get('filing', { form_type: form });
            if (body.status === 'error' || !r.ok) fail(r, body, '/edgar_filings/archive');
            events.push(...filingEvents(symbol, (body.values as TdFiling[] | undefined) ?? []));
          }
        }),
      );
    await Promise.all(jobs);
    // one id per event (providers occasionally repeat a row)
    const seen = new Set<string>();
    const unique = events.filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)));
    return { events: unique, issues, context };
  }

  subscribe(symbol: string, listener: (msg: StreamMessage) => void): () => void {
    const es = new EventSource(`/api/td/stream?${new URLSearchParams({ symbol })}`);
    this.subs++;
    // market hours come from the source calendar (no provider call)
    const cal = this.sessionCalendar(symbol);
    const now = Date.now();
    const day = localDateKey(now, cal.zone);
    const open = cal.isTradingDay(day) && now >= cal.sessionOpen(day) && now < cal.sessionClose(day);
    queueMicrotask(() => listener({ type: 'market', state: open ? 'open' : 'closed', detail: open ? undefined : 'outside the trading session by the source calendar' }));
    es.onmessage = (ev) => {
      try {
        listener(JSON.parse(ev.data) as StreamMessage);
      } catch {
        /* ignore malformed */
      }
    };
    es.onerror = () => listener({ type: 'transport', state: es.readyState === EventSource.CLOSED ? 'offline' : 'retrying' });
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.subs--;
      es.close();
    };
  }
}

/** Types loaded by default: cheap ones. Insider (200 credits) and analyst (275) load when switched on. */
/** Retries of an event request the server declined for the per-minute credit limit. */
const EVENT_RETRIES = 2;

export const DEFAULT_EVENT_TYPES: readonly EventType[] = ['earnings', 'dividend', 'split', 'press'];

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

interface TdEarning {
  date: string;
  time?: string;
  eps_actual?: number | string | null;
  eps_estimate?: number | string | null;
}
interface TdInsider {
  full_name: string;
  position: string;
  date_reported: string;
  is_direct: boolean;
  shares: number;
  value: number;
  description: string;
}
interface TdRating {
  date: string;
  time?: string | null;
  firm: string;
  analyst_name?: string | null;
  rating_change: string;
  rating_current: string | null;
  rating_prior: string | null;
  price_target_current?: number | null;
  price_target_prior?: number | null;
}
interface TdPress {
  id: string;
  datetime: string;
  title: string;
  body?: string;
}

/**
 * Insider filings grouped by reporting date. Only open-market trades carry a direction:
 * "Sale…" → sell, "Purchase…" → buy; awards, gifts and option exercises are 'other'.
 */
export function insiderEvents(symbol: string, rows: readonly TdInsider[]): MarketEvent[] {
  const byDay = new Map<string, TdInsider[]>();
  for (const t of rows) {
    if (!ISO_DAY.test(t.date_reported)) continue;
    const list = byDay.get(t.date_reported) ?? [];
    list.push(t);
    byDay.set(t.date_reported, list);
  }
  const out: MarketEvent[] = [];
  for (const [date, list] of byDay) {
    let buyValue = 0;
    let sellValue = 0;
    for (const t of list) {
      if (/^sale/i.test(t.description)) sellValue += Number(t.value) || 0;
      else if (/^purchase|^buy/i.test(t.description)) buyValue += Number(t.value) || 0;
    }
    const side = buyValue > 0 && sellValue > 0 ? 'mixed' : buyValue > 0 ? 'buy' : sellValue > 0 ? 'sell' : 'other';
    out.push({
      id: `${symbol}:insider:${date}`,
      symbol,
      type: 'insider',
      date,
      timing: 'unknown',
      source: 'Twelve Data /insider_transactions',
      details: {
        kind: 'insider',
        side,
        buyValue,
        sellValue,
        trades: list.map((t) => ({ name: t.full_name, position: t.position, shares: Number(t.shares) || 0, value: Number(t.value) || 0, direct: Boolean(t.is_direct), description: t.description })),
      },
    });
  }
  return out;
}

const RANK: Record<string, number> = {
  'strong sell': 0, sell: 1, underperform: 1, underweight: 1, reduce: 1,
  hold: 2, neutral: 2, 'equal-weight': 2, 'equal weight': 2, 'market perform': 2, 'sector perform': 2, 'in-line': 2, 'peer perform': 2, 'sector weight': 2,
  buy: 3, outperform: 3, overweight: 3, accumulate: 3, 'market outperform': 3, 'sector outperform': 3, positive: 3,
  'strong buy': 4, 'top pick': 4, 'conviction buy': 4,
};

/**
 * Analyst actions, one event per firm and day. Direction: upgrade/downgrade as labelled; for
 * maintains/reiterates/initiates the change of price target decides; otherwise flat. The
 * provider's time of day has no documented time zone, so it is kept as text, not used for timing.
 */
export function analystEvents(symbol: string, rows: readonly TdRating[]): MarketEvent[] {
  return rows
    .filter((r) => ISO_DAY.test(r.date))
    .map((r, i) => {
      const from = r.price_target_prior ?? null;
      const to = r.price_target_current ?? null;
      const ch = (r.rating_change ?? '').toLowerCase();
      const rf = r.rating_prior ? RANK[r.rating_prior.toLowerCase()] : undefined;
      const rt = r.rating_current ? RANK[r.rating_current.toLowerCase()] : undefined;
      const direction: 'up' | 'down' | 'flat' =
        ch === 'upgrade' ? 'up'
        : ch === 'downgrade' ? 'down'
        : rf !== undefined && rt !== undefined && rf !== rt ? (rt > rf ? 'up' : 'down')
        : from !== null && to !== null && to !== from ? (to > from ? 'up' : 'down')
        : 'flat';
      return {
        id: `${symbol}:analyst:${r.date}:${r.firm}:${i}`,
        symbol,
        type: 'analyst' as const,
        date: r.date,
        timing: 'unknown' as const,
        label: r.firm,
        source: 'Twelve Data /analyst_ratings/us_equities',
        details: { kind: 'analyst' as const, firm: r.firm, action: r.rating_change, direction, ratingFrom: r.rating_prior, ratingTo: r.rating_current, targetFrom: from, targetTo: to },
      };
    });
}

/** "Apple Inc." → "Apple"; "Microsoft Corp." → "Microsoft". */
export function companyWord(name: string): string {
  return name.replace(/[,.]/g, ' ').split(/\s+/).filter(Boolean)[0] ?? name;
}

/**
 * Press releases about the company. The provider may return releases that only mention the
 * symbol elsewhere, so a release is kept only if its title names the company or its body
 * carries the ticker as "(EXCHANGE: SYMBOL)". Timing comes from the release instant when the
 * source gives an offset: before the open → bmo, after the close → amc, during → dmh.
 */
export function pressEvents(symbol: string, company: string, rows: readonly TdPress[], cal: SessionCalendar): MarketEvent[] {
  const tickerRe = new RegExp(`\\(\\s*[A-Za-z ]+:\\s*${symbol.replace(/[.^$*+?()[\]{}|\\/]/g, '\\$&')}\\s*\\)`);
  const out: MarketEvent[] = [];
  for (const p of rows) {
    const about = new RegExp(`\\b${company}\\b`, 'i').test(p.title ?? '') || tickerRe.test(p.body ?? '');
    if (!about) continue;
    const hasOffset = /([+-]\d{2}:?\d{2}|Z)$/.test(p.datetime ?? '');
    const instant = hasOffset ? Date.parse(p.datetime) : NaN;
    let date: string;
    let timing: MarketEvent['timing'] = 'unknown';
    if (Number.isFinite(instant)) {
      const day = localDateKey(instant, cal.zone);
      date = isoDate(day);
      if (cal.isTradingDay(day)) timing = instant < cal.sessionOpen(day) ? 'bmo' : instant >= cal.sessionClose(day) ? 'amc' : 'dmh';
      else timing = 'bmo'; // weekend/holiday: the next session is the first to react
    } else if (ISO_DAY.test((p.datetime ?? '').slice(0, 10))) date = p.datetime.slice(0, 10);
    else continue;
    out.push({
      id: `${symbol}:press:${p.id}`,
      symbol,
      type: 'press',
      date,
      timing,
      label: p.title,
      source: 'Twelve Data /press_releases',
      details: { kind: 'press', title: p.title, url: null, instant: Number.isFinite(instant) ? instant : null },
    });
  }
  return out;
}

interface TdIncome {
  fiscal_date: string;
  quarter: number;
  year: number;
  sales: number | null;
  net_income: number | null;
}
interface TdEstimate {
  date: string;
  period: string;
  number_of_analysts?: number | null;
  avg_estimate?: number | null;
  low_estimate?: number | null;
  high_estimate?: number | null;
}
interface TdFiling {
  filed_at: number;
  form_type: string;
  filing_url?: string;
  files?: { name: string; type?: string; url: string }[];
}

/** Income statements, newest first, each with the same fiscal quarter a year earlier when present. */
export function statements(rows: readonly TdIncome[]): QuarterStatement[] {
  const out = rows
    .filter((r) => ISO_DAY.test(r.fiscal_date))
    .map((r) => ({ fiscalDate: r.fiscal_date, quarter: Number(r.quarter), year: Number(r.year), revenue: num(r.sales), netIncome: num(r.net_income), revenueYearAgo: null as number | null }))
    .sort((a, b) => (a.fiscalDate < b.fiscalDate ? 1 : -1));
  for (const s of out) s.revenueYearAgo = out.find((x) => x.quarter === s.quarter && x.year === s.year - 1)?.revenue ?? null;
  return out;
}

/**
 * SEC filings (8-K material events, 10-Q quarterly, 10-K annual). The archive gives the filing
 * DATE only (midnight UTC), so the time of day is unknown.
 */
export function filingEvents(symbol: string, rows: readonly TdFiling[]): MarketEvent[] {
  const out: MarketEvent[] = [];
  for (const f of rows) {
    if (!Number.isFinite(f.filed_at)) continue;
    const date = new Date(f.filed_at * 1000).toISOString().slice(0, 10);
    const doc = f.files?.find((x) => x.type === f.form_type)?.url ?? f.filing_url ?? null;
    const url = doc && /^https:\/\/www\.sec\.gov\//.test(doc) ? doc : null;
    out.push({
      id: `${symbol}:filing:${f.form_type}:${date}:${out.length}`,
      symbol,
      type: 'filing',
      date,
      timing: 'unknown',
      label: f.form_type,
      source: 'Twelve Data /edgar_filings/archive (SEC EDGAR)',
      details: { kind: 'filing', form: f.form_type, url },
    });
  }
  return out;
}
