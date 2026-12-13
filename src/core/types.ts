/**
 * Tide core types. Pure data — no DOM, Canvas, network or storage.
 *
 * Time conventions (explicit, see docs/ARCHITECTURE.md):
 *  - Intraday bars (1min..1h): `t` is the UTC epoch ms of the bar OPEN instant.
 *  - Daily / weekly bars: `t` is a DATE KEY = Date.UTC(y, m-1, d) of the exchange-local
 *    trading date (weekly: Monday of the week). It is NOT an instant and must never be
 *    formatted with a time of day or converted through a timezone.
 */

export type Interval = '1min' | '5min' | '15min' | '1h' | '1day' | '1week';

export const INTERVALS: readonly Interval[] = ['1min', '5min', '15min', '1h', '1day', '1week'];

export interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** null = volume unknown (e.g. bar aggregated from price observations). Never 0 as a placeholder. */
  v: number | null;
  /** Locally aggregated from live price observations and not yet reconciled with official history. */
  provisional?: boolean;
}

/** A single price observation from a live stream. Not a trade, not an OHLC bar. */
export interface PriceObservation {
  symbol: string;
  price: number;
  /** UTC epoch ms of the observation as reported by the source. */
  time: number;
  /** Cumulative day volume if provided; never summed into bar volume. */
  dayVolume?: number | null;
}

export type EventTiming = 'bmo' | 'amc' | 'dmh' | 'unknown';

export interface MarketEvent {
  id: string;
  symbol: string;
  type: 'earnings';
  /** Exchange-local publication date, YYYY-MM-DD. No invented time of day. */
  date: string;
  /** bmo = before market open, amc = after market close, dmh = during market hours. */
  timing: EventTiming;
  label?: string;
  source: string;
  synthetic?: boolean;
}

export interface Instrument {
  symbol: string;
  name: string;
  exchange: string;
  currency: string;
  timezone: string;
  kind: 'equity' | 'index' | 'crypto' | 'other';
  synthetic?: boolean;
}

export type TransportState = 'idle' | 'connecting' | 'open' | 'retrying' | 'offline' | 'closed' | 'auth_error';

export type DataState =
  | 'empty'
  | 'loading'
  | 'history'
  | 'forming'
  | 'reconciling'
  | 'partial'
  | 'error'
  | 'market_closed';

export interface GapRecord {
  /** First missing bucket key (bar time). */
  from: number;
  /** Last missing bucket key (bar time). */
  to: number;
  /** Count of expected buckets that are missing. */
  count: number;
  reason: 'missing' | 'stream_gap';
  repaired?: boolean;
}

export type ChartType = 'candles' | 'line';
