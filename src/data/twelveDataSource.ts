/**
 * Twelve Data mode (optional). Talks ONLY to the local adapter (/api/td/*); the key stays
 * in the server environment. Prices from the stream are observations, not OHLC candles:
 * the chart builds provisional bars and reconciles them with /time_series.
 *
 * STATUS: REST history and /earnings verified against the live API on 2026-12-13 (weekend: no stream ticks for equities).
 */
import type { Bar, Instrument, MarketEvent } from '../core/types';
import { INTERVALS } from '../core/types';
import type { CalendarSpec } from '../core/calendar';
import { dateKey, isoDate, localDateKey } from '../core/time';
import { SessionCalendar } from '../core/calendar';
import { closeInstant } from '../core/timeframes';
import { DataError, type DataSource, type HistoryRequest, type HistoryResponse, type SourceCapabilities, type StreamMessage } from './source';
import { DEMO_CALENDAR } from './fixtures/generator';

const AUTH_MESSAGE =
  'Twelve Data отклонил ключ (401/403). Проверьте ключ в окружении локального сервера (.env.local) и перезапустите dev-сервер; часть данных доступна только на платных планах.';

const US_CAL: CalendarSpec = { ...DEMO_CALENDAR, id: 'XNYS-approx (2024–2026, regular hours)' };
const CRYPTO_CAL: CalendarSpec = { id: '24x7-UTC', timezone: 'UTC', open: '00:00', close: '24:00', weekend: [], holidays: [], validFrom: '2000-01-01', validTo: '2100-01-01' };

const INSTRUMENTS: Instrument[] = [
  { symbol: 'AAPL', name: 'Apple Inc.', exchange: 'NASDAQ', currency: 'USD', timezone: 'America/New_York', kind: 'equity' },
  { symbol: 'MSFT', name: 'Microsoft Corp.', exchange: 'NASDAQ', currency: 'USD', timezone: 'America/New_York', kind: 'equity' },
  { symbol: 'SPY', name: 'SPDR S&P 500 ETF', exchange: 'NYSE ARCA', currency: 'USD', timezone: 'America/New_York', kind: 'other' },
  { symbol: 'BTC/USD', name: 'Bitcoin / US Dollar', exchange: 'Crypto', currency: 'USD', timezone: 'UTC', kind: 'crypto' },
];

export class TwelveDataSource implements DataSource {
  private subs = 0;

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
      synthetic: false,
      intervals: [...INTERVALS],
      live: true,
      events: true,
      attribution: 'Data: Twelve Data. Live candles are aggregated locally from price events (provisional).',
      note: 'Поток цен → локальные предварительные свечи; проверено на живом API 2026-12-13',
    };
  }

  async instruments(): Promise<Instrument[]> {
    return INSTRUMENTS;
  }

  calendar(symbol: string): CalendarSpec {
    return symbol.includes('/') ? CRYPTO_CAL : US_CAL;
  }

  now(): number {
    return Date.now();
  }

  activeSubscriptions(): number {
    return this.subs;
  }

  async loadHistory(req: HistoryRequest, signal: AbortSignal): Promise<HistoryResponse> {
    const q = new URLSearchParams({ symbol: req.symbol, interval: req.interval, outputsize: String(req.limit) });
    const daily = req.interval === '1day' || req.interval === '1week';
    const fmt = (t: number) => (daily ? isoDate(t) : new Date(t).toISOString().slice(0, 19).replace('T', ' '));
    if (req.endBefore !== undefined) q.set('end_date', fmt(req.endBefore - (daily ? 86400000 : 1000)));
    if (req.range) {
      q.set('start_date', fmt(req.range.from));
      if (req.range.to < Number.MAX_SAFE_INTEGER) q.set('end_date', fmt(req.range.to));
    }
    const r = await fetch(`/api/td/time_series?${q}`, { signal }).catch((e: Error) => {
      throw new DataError(e.name === 'AbortError' ? 'aborted' : 'network', e.message);
    });
    if (r.status === 429) throw new DataError('rate_limit', 'Лимит запросов Twelve Data исчерпан');
    if (r.status === 401 || r.status === 403) throw new DataError('auth', AUTH_MESSAGE);
    const body = (await r.json()) as { status?: string; message?: string; code?: number; values?: { datetime: string; open: string; high: string; low: string; close: string; volume?: string }[] };
    if (body.status === 'error') {
      if (body.code === 400 && /no data/i.test(body.message ?? '')) return { bars: [], earliestReached: true, fetchedAt: Date.now(), asOf: Date.now(), provenance: 'twelvedata' };
      if (body.code === 401 || body.code === 403) throw new DataError('auth', AUTH_MESSAGE);
      throw new DataError(body.code === 429 ? 'rate_limit' : 'provider', body.message ?? 'provider error');
    }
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
      const cal = new SessionCalendar(this.calendar(req.symbol));
      if (closeInstant(last.t, req.interval, cal) > Date.now()) last.provisional = true;
    }
    return { bars, earliestReached: bars.length < req.limit && !req.range, fetchedAt: Date.now(), asOf: Date.now(), provenance: 'twelvedata' };
  }

  async loadEvents(symbol: string, signal: AbortSignal): Promise<MarketEvent[]> {
    // earnings exist only for companies: no provider call (and no credits) for crypto or FX
    if (INSTRUMENTS.find((i) => i.symbol === symbol)?.kind === 'crypto') return [];
    const r = await fetch(`/api/td/earnings?${new URLSearchParams({ symbol })}`, { signal });
    const body = (await r.json()) as { status?: string; message?: string; earnings?: { date: string; time?: string }[] };
    if (body.status === 'error' && /no earning/i.test(body.message ?? '')) return [];
    if (body.status === 'error' || !r.ok) throw new DataError(r.status === 403 ? 'entitlement' : 'provider', body.message ?? '/earnings недоступен на этом тарифе');
    return (body.earnings ?? []).map((e) => ({
      id: `${symbol}:earnings:${e.date}`,
      symbol,
      type: 'earnings',
      date: e.date,
      timing: e.time === 'Pre Market' ? 'bmo' : e.time === 'After Hours' ? 'amc' : 'unknown',
      label: e.date, // the provider gives no fiscal-quarter label; we do not invent one
      source: 'Twelve Data /earnings',
      synthetic: false,
    }));
  }

  subscribe(symbol: string, listener: (msg: StreamMessage) => void): () => void {
    const es = new EventSource(`/api/td/stream?${new URLSearchParams({ symbol })}`);
    this.subs++;
    // market hours come from the source calendar (no provider call)
    const cal = new SessionCalendar(this.calendar(symbol));
    const now = Date.now();
    const day = localDateKey(now, cal.timezone);
    const open = cal.isTradingDay(day) && now >= cal.sessionOpen(day) && now < cal.sessionClose(day);
    queueMicrotask(() => listener({ type: 'market', state: open ? 'open' : 'closed', detail: open ? undefined : 'вне торговой сессии по календарю источника' }));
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
