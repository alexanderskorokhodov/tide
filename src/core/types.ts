/**
 * Tide core types. Pure data — no DOM, Canvas, network or storage.
 *
 * Time conventions (explicit, see docs/ARCHITECTURE.md):
 *  - Intraday bars (1min..1h): `t` is the UTC epoch ms of the bar OPEN instant.
 *  - Daily / weekly bars: `t` is a DATE KEY = Date.UTC(y, m-1, d) of the exchange-local
 *    trading date (weekly: Monday of the week). It is NOT an instant and must never be
 *    formatted with a time of day or converted through a timezone.
 */

export type Interval = '1s' | '5s' | '15s' | '1min' | '5min' | '15min' | '1h' | '1day' | '1week';

/**
 * Receipt intervals (ADR-0015): bars keyed by the instant Tide RECEIVED a price, not by the
 * source stamp. Live only — no history, never reconciled, never cached as official.
 */
export type ReceiptInterval = '1s' | '5s' | '15s';

export const RECEIPT_INTERVALS: readonly ReceiptInterval[] = ['1s', '5s', '15s'];

export function isReceiptInterval(i: Interval): i is ReceiptInterval {
  return i === '1s' || i === '5s' || i === '15s';
}

export const INTERVALS: readonly Interval[] = ['1s', '5s', '15s', '1min', '5min', '15min', '1h', '1day', '1week'];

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

/** Corporate event kinds the chart knows how to place and measure. */
export type EventType = 'earnings' | 'dividend' | 'split' | 'insider' | 'analyst' | 'press' | 'filing';

export const EVENT_TYPES: readonly EventType[] = ['earnings', 'dividend', 'split', 'insider', 'analyst', 'press', 'filing'];

/** Type-specific facts, exactly as the source reports them (nothing inferred). */
export type EventDetails =
  | { kind: 'dividend'; /** cash per share, split-adjusted by the source */ amount: number; currency: string }
  | { kind: 'split'; description: string; /** "4-for-1" → from 4, to 1 */ fromFactor: number; toFactor: number }
  | {
      kind: 'insider';
      /** net direction of the day's open-market trades; 'other' = awards, gifts, exercises only */
      side: 'buy' | 'sell' | 'mixed' | 'other';
      buyValue: number;
      sellValue: number;
      trades: { name: string; position: string; shares: number; value: number; direct: boolean; description: string }[];
    }
  | {
      kind: 'analyst';
      firm: string;
      action: string;
      direction: 'up' | 'down' | 'flat';
      ratingFrom: string | null;
      ratingTo: string | null;
      targetFrom: number | null;
      targetTo: number | null;
    }
  | { kind: 'press'; title: string; url: string | null; /** UTC instant when the source gives a time */ instant: number | null }
  | { kind: 'filing'; /** SEC form: 8-K, 10-Q, 10-K */ form: string; url: string | null };

export interface MarketEvent {
  id: string;
  symbol: string;
  type: EventType;
  /** Exchange-local publication date, YYYY-MM-DD. No invented time of day. */
  date: string;
  /** bmo = before market open, amc = after market close, dmh = during market hours. */
  timing: EventTiming;
  label?: string;
  source: string;
  /** Earnings: figures published with the release, exactly as the source reports them. */
  figures?: EarningsFigures;
  /** Other types: their facts. */
  details?: EventDetails;
}

/**
 * Earnings-per-share figures of one release. `null` = not published (yet). The source does not
 * say whether EPS is GAAP or adjusted, and revenue is not part of it — nothing is inferred.
 */
export interface EarningsFigures {
  /** Reported EPS, in `currency` per share. */
  epsActual: number | null;
  /** Consensus EPS estimate before the release. */
  epsEstimate: number | null;
  currency: string;
  /** Quarterly income statement matched to this release (see `matchStatement`), when the source has it. */
  statement?: QuarterStatement | null;
}

/** One fiscal quarter of the income statement, as reported by the source. */
export interface QuarterStatement {
  /** Last day of the fiscal quarter, YYYY-MM-DD. */
  fiscalDate: string;
  quarter: number;
  year: number;
  revenue: number | null;
  netIncome: number | null;
  /** Revenue of the same fiscal quarter a year earlier, when the source has it. */
  revenueYearAgo: number | null;
}

export interface Instrument {
  symbol: string;
  name: string;
  exchange: string;
  currency: string;
  timezone: string;
  kind: 'equity' | 'index' | 'crypto' | 'other';
  /** Exchange MIC of this listing when the ticker alone is ambiguous (found by search). */
  mic?: string;
  /** Provider instrument type, e.g. 'Common Stock', 'ETF', 'Digital Currency'. */
  type?: string;
  country?: string;
}

export type TransportState = 'idle' | 'connecting' | 'open' | 'retrying' | 'offline' | 'closed' | 'auth_error';

export type DataState =
  | 'empty'
  | 'loading'
  /** Previously fetched official bars shown with their as-of while fresh history is requested. Never "live". */
  | 'cached'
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
