/** Display formatting (locale-aware via Intl). Daily keys are formatted as dates only. */
import { isIntraday } from '../core/market-data';
import { isReceiptInterval } from '../core/shared';
import type { Formatters } from '../view/model';
import type { Translate } from './i18n';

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

/**
 * @param locale BCP 47 tag for Intl (the resolved formatting locale, ADR-0016).
 * @param t translator for the few words formatters add ("Week of", "pp", "n/a", K/M/B).
 */
export function makeFormatters(locale: string, tz: string, t: Translate): Formatters {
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
    barTime(ts, interval) {
      if (!isIntraday(interval)) {
        const d = fmt(locale, 'UTC', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(ts);
        return interval === '1week' ? t('format.weekOf', { date: d }) : d;
      }
      // receipt bars (ADR-0015): Tide's receipt time, with seconds, always labelled as received
      if (isReceiptInterval(interval)) {
        const time = fmt(locale, tz, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(ts);
        return t('format.received', { time });
      }
      return fmt(locale, tz, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ts);
    },
    axis(ts, interval, weight) {
      if (!isIntraday(interval)) {
        if (weight >= 8) return fmt(locale, 'UTC', { year: 'numeric' }).format(ts);
        if (weight >= 7) return fmt(locale, 'UTC', { month: 'short' }).format(ts);
        return fmt(locale, 'UTC', { day: 'numeric', month: 'short' }).format(ts);
      }
      if (weight >= 6) return fmt(locale, tz, { day: 'numeric', month: 'short' }).format(ts);
      // second-level ticks (weight < Minute) exist only on receipt intervals
      if (weight < 1) return fmt(locale, tz, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(ts);
      return fmt(locale, tz, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ts);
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
      return t('format.pp', { value: `${sign(v)}${nf(2).format(Math.abs(v))}` });
    },
    volume(v) {
      if (v === null) return t('common.na');
      if (v >= 1e9) return `${nf(2).format(v / 1e9)}B`;
      if (v >= 1e6) return `${nf(2).format(v / 1e6)}M`;
      if (v >= 1e3) return `${nf(1).format(v / 1e3)}K`;
      return nf(0).format(v);
    },
  };
}
