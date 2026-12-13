/**
 * Interval math: bucketing instants into bars, bar close instants, expected bars and
 * explicit gap detection. All session boundaries come from a supplied SessionCalendar.
 */
import type { Bar, GapRecord, Interval } from './shared';
import { DAY, MINUTE, HOUR, localDateKey, weekday } from './shared';
import type { SessionCalendar } from './calendar';

export const INTRADAY_STEP: Record<string, number> = {
  // receipt intervals (ADR-0015): step of the RECEIPT-time bucket, see receiptBars.ts
  '1s': 1_000,
  '5s': 5_000,
  '15s': 15_000,
  '1min': MINUTE,
  '5min': 5 * MINUTE,
  '15min': 15 * MINUTE,
  '1h': HOUR,
};

export function isIntraday(i: Interval): boolean {
  return i in INTRADAY_STEP;
}

export const INTERVAL_LABEL: Record<Interval, string> = {
  '1s': '1s',
  '5s': '5s',
  '15s': '15s',
  '1min': '1m',
  '5min': '5m',
  '15min': '15m',
  '1h': '1h',
  '1day': '1D',
  '1week': '1W',
};

function mondayOf(dayKey: number): number {
  return dayKey - ((weekday(dayKey) + 6) % 7) * DAY;
}

/**
 * Bar key for an instant. Returns null when the instant is outside the regular session
 * (the prototype shows regular-session data only).
 */
export function bucketOf(instant: number, interval: Interval, cal: SessionCalendar): number | null {
  const day = localDateKey(instant, cal.zone);
  if (!cal.isTradingDay(day)) return null;
  const open = cal.sessionOpen(day);
  const close = cal.sessionClose(day);
  if (instant < open || instant >= close) return null;
  if (interval === '1day') return day;
  if (interval === '1week') return mondayOf(day);
  const step = INTRADAY_STEP[interval];
  return open + Math.floor((instant - open) / step) * step;
}

/** Trading date of a bar key. */
export function barDay(barT: number, interval: Interval, cal: SessionCalendar): number {
  return isIntraday(interval) ? localDateKey(barT, cal.zone) : barT;
}

/** The instant at which a bar's close price is observed. */
export function closeInstant(barT: number, interval: Interval, cal: SessionCalendar): number {
  if (isIntraday(interval)) {
    const day = localDateKey(barT, cal.zone);
    return Math.min(barT + INTRADAY_STEP[interval], cal.sessionClose(day));
  }
  if (interval === '1day') return cal.sessionClose(barT);
  // weekly: close of the last trading day of that week
  let last = barT;
  for (let k = barT; k < barT + 7 * DAY; k += DAY) if (cal.isTradingDay(k)) last = k;
  return cal.sessionClose(last);
}

/** Next expected bar key after `barT`. */
export function nextBucket(barT: number, interval: Interval, cal: SessionCalendar): number {
  if (interval === '1day') return cal.nextTradingDay(barT);
  if (interval === '1week') {
    let k = barT + 7 * DAY;
    for (let i = 0; i < 10; i++) {
      if (cal.tradingDaysBetween(k, k + 4 * DAY).length > 0) return k;
      k += 7 * DAY;
    }
    return k;
  }
  const step = INTRADAY_STEP[interval];
  const day = localDateKey(barT, cal.zone);
  const n = barT + step;
  if (n < cal.sessionClose(day)) return n;
  return cal.sessionOpen(cal.nextTradingDay(day));
}

/**
 * Explicit gaps: expected bars (per calendar) that are absent between consecutive loaded bars.
 * Closed-market periods are not gaps. Only evaluated where the calendar is valid.
 */
export function findGaps(bars: readonly Bar[], interval: Interval, cal: SessionCalendar, maxScan = 20000): GapRecord[] {
  const gaps: GapRecord[] = [];
  for (let i = 0; i + 1 < bars.length; i++) {
    const a = bars[i].t;
    const b = bars[i + 1].t;
    if (!cal.covers(barDay(a, interval, cal))) continue;
    let k = nextBucket(a, interval, cal);
    if (k >= b) continue;
    let count = 0;
    const from = k;
    let last = k;
    while (k < b && count < maxScan) {
      count++;
      last = k;
      k = nextBucket(k, interval, cal);
    }
    gaps.push({ from, to: last, count, reason: 'missing' });
  }
  return gaps;
}

/** Aggregate finer bars into `interval`. OHLC: first open, max high, min low, last close. */
export function aggregate(bars: readonly Bar[], from: Interval, interval: Interval, cal: SessionCalendar): Bar[] {
  const out: Bar[] = [];
  let cur: Bar | null = null;
  const srcIntraday = isIntraday(from);
  for (const b of bars) {
    // Intraday source bars are bucketed by their open instant; daily source bars by date key.
    const key = srcIntraday ? bucketOf(b.t, interval, cal) : interval === '1week' ? mondayOf(b.t) : b.t;
    if (key === null) continue;
    if (!cur || cur.t !== key) {
      cur = { t: key, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v };
      if (b.provisional) cur.provisional = true;
      out.push(cur);
    } else {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      cur.v = cur.v === null || b.v === null ? null : cur.v + b.v;
      if (b.provisional) cur.provisional = true;
    }
  }
  return out;
}

/** Bars per regular session for an intraday interval (approximate, for span conversion). */
export function barsPerSession(interval: Interval): number {
  switch (interval) {
    case '1s':
      return 390 * 60;
    case '5s':
      return 390 * 12;
    case '15s':
      return 390 * 4;
    case '1min':
      return 390;
    case '5min':
      return 78;
    case '15min':
      return 26;
    case '1h':
      return 7;
    case '1day':
      return 1;
    case '1week':
      return 0.2;
  }
}
