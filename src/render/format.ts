/** Display formatting (locale-aware via Intl). Daily keys are formatted as dates only. */
import type { Interval } from '../core/types';
import { isIntraday } from '../core/timeframes';

const cache = new Map<string, Intl.DateTimeFormat>();
function fmt(locale: string, tz: string, o: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale}|${tz}|${JSON.stringify(o)}`;
  let f = cache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, { timeZone: tz, ...o });
    cache.set(key, f);
  }
  return f;
}

export interface Formatters {
  locale: string;
  tz: string;
  /** Full label for the inspector. */
  barTime(t: number, interval: Interval): string;
  /** Short axis label by tick weight. */
  axis(t: number, interval: Interval, weight: number): string;
  date(dayKey: number): string;
  dateShort(dayKey: number): string;
  time(utc: number): string;
  price(v: number, decimals: number): string;
  pct(v: number): string;
  pp(v: number): string;
  volume(v: number | null): string;
}

export function makeFormatters(locale: string, tz: string): Formatters {
  const num = (d: number) => new Intl.NumberFormat(locale, { minimumFractionDigits: d, maximumFractionDigits: d });
  const numCache = new Map<number, Intl.NumberFormat>();
  const nf = (d: number) => {
    let f = numCache.get(d);
    if (!f) numCache.set(d, (f = num(d)));
    return f;
  };
  const sign = (v: number) => (v > 0 ? '+' : v < 0 ? '−' : '±');
  return {
    locale,
    tz,
    barTime(t, interval) {
      if (!isIntraday(interval)) {
        const d = fmt(locale, 'UTC', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(t);
        return interval === '1week' ? `Неделя с ${d}` : d;
      }
      return fmt(locale, tz, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(t);
    },
    axis(t, interval, weight) {
      if (!isIntraday(interval)) {
        if (weight >= 8) return fmt(locale, 'UTC', { year: 'numeric' }).format(t);
        if (weight >= 7) return fmt(locale, 'UTC', { month: 'short' }).format(t);
        return fmt(locale, 'UTC', { day: 'numeric', month: 'short' }).format(t);
      }
      if (weight >= 6) return fmt(locale, tz, { day: 'numeric', month: 'short' }).format(t);
      return fmt(locale, tz, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(t);
    },
    date(k) {
      return fmt(locale, 'UTC', { day: 'numeric', month: 'short', year: 'numeric' }).format(k);
    },
    dateShort(k) {
      return fmt(locale, 'UTC', { day: 'numeric', month: 'short' }).format(k);
    },
    time(utc) {
      return fmt(locale, tz, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(utc);
    },
    price(v, d) {
      return nf(d).format(v);
    },
    pct(v) {
      if (!Number.isFinite(v)) return '—';
      return `${sign(v)}${nf(2).format(Math.abs(v))}%`;
    },
    pp(v) {
      if (!Number.isFinite(v)) return '—';
      return `${sign(v)}${nf(2).format(Math.abs(v))} п.п.`;
    },
    volume(v) {
      if (v === null) return 'н/д';
      if (v >= 1e9) return `${nf(2).format(v / 1e9)}B`;
      if (v >= 1e6) return `${nf(2).format(v / 1e6)}M`;
      if (v >= 1e3) return `${nf(1).format(v / 1e3)}K`;
      return nf(0).format(v);
    },
  };
}
