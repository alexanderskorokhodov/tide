/**
 * Trading session calendar. The core never hard-codes an exchange schedule: a calendar
 * description is supplied by the data source / host (see data/calendars.ts).
 */
import { DAY, dateKey, isoDate, weekday, zonedToUtc, type ZoneRules } from './shared';

export interface CalendarSpec {
  id: string;
  timezone: string;
  /** Regular session open/close, exchange-local 'HH:MM'. */
  open: string;
  close: string;
  /** Non-trading weekdays, 0 = Sunday. */
  weekend: number[];
  /** Full-day closures, 'YYYY-MM-DD'. */
  holidays: string[];
  /** Early closes, 'YYYY-MM-DD' → 'HH:MM'. */
  earlyCloses?: Record<string, string>;
  /** Range the calendar is known to be valid for ('YYYY-MM-DD'). */
  validFrom: string;
  validTo: string;
}

/**
 * Extends a published calendar backwards with sessions observed in official daily history: before
 * `validFrom`, a weekday with no daily bar is taken as a market holiday and the calendar becomes
 * valid from the first bar. Early closes are unknown there (daily alignment does not need them).
 * A vendor gap would also read as a holiday — hence a distinct id, so the UI can say so.
 */
export function extendWithHistory(spec: CalendarSpec, dailyKeys: readonly number[]): CalendarSpec {
  const from = dateKey(spec.validFrom);
  const keys = dailyKeys.filter((k) => k < from);
  if (keys.length < 20) return spec;
  const have = new Set(keys);
  const first = keys[0];
  const extra: string[] = [];
  for (let k = first; k < from; k += DAY) {
    if (spec.weekend.includes(weekday(k))) continue;
    if (!have.has(k)) extra.push(isoDate(k));
  }
  return {
    ...spec,
    id: `${spec.id} + sessions from daily history since ${isoDate(first)}`,
    holidays: [...extra, ...spec.holidays],
    validFrom: isoDate(first),
  };
}

function hm(s: string): [number, number] {
  const [h, m] = s.split(':').map(Number);
  return [h, m];
}

export class SessionCalendar {
  readonly spec: CalendarSpec;
  private readonly holidays: Set<number>;
  private readonly validFrom: number;
  private readonly validTo: number;
  private readonly openCache = new Map<number, number>();
  private readonly closeCache = new Map<number, number>();

  /** Zone rules for `spec.timezone`, supplied by the caller (a platform adapter). */
  readonly zone: ZoneRules;

  constructor(spec: CalendarSpec, zone: ZoneRules) {
    if (zone.id !== spec.timezone) throw new Error(`SessionCalendar: zone ${zone.id} does not match calendar timezone ${spec.timezone}`);
    this.spec = spec;
    this.zone = zone;
    this.holidays = new Set(spec.holidays.map(dateKey));
    this.validFrom = dateKey(spec.validFrom);
    this.validTo = dateKey(spec.validTo);
  }

  get timezone(): string {
    return this.spec.timezone;
  }

  /** True when the date is inside the range this calendar describes. */
  covers(key: number): boolean {
    return key >= this.validFrom && key <= this.validTo;
  }

  isTradingDay(key: number): boolean {
    if (this.spec.weekend.includes(weekday(key))) return false;
    return !this.holidays.has(key);
  }

  /** First trading day strictly after key. */
  nextTradingDay(key: number): number {
    let k = key + DAY;
    for (let i = 0; i < 30 && !this.isTradingDay(k); i++) k += DAY;
    return k;
  }

  /** Last trading day strictly before key. */
  prevTradingDay(key: number): number {
    let k = key - DAY;
    for (let i = 0; i < 30 && !this.isTradingDay(k); i++) k -= DAY;
    return k;
  }

  /** Trading day `n` sessions away from a trading day (n may be negative). */
  shiftTradingDays(key: number, n: number): number {
    let k = key;
    if (n > 0) for (let i = 0; i < n; i++) k = this.nextTradingDay(k);
    else for (let i = 0; i < -n; i++) k = this.prevTradingDay(k);
    return k;
  }

  sessionOpen(key: number): number {
    let v = this.openCache.get(key);
    if (v === undefined) {
      const [h, m] = hm(this.spec.open);
      v = zonedToUtc(key, h, m, this.zone);
      this.openCache.set(key, v);
    }
    return v;
  }

  sessionClose(key: number): number {
    let v = this.closeCache.get(key);
    if (v === undefined) {
      const early = this.spec.earlyCloses?.[isoDate(key)];
      const [h, m] = hm(early ?? this.spec.close);
      v = zonedToUtc(key, h, m, this.zone);
      this.closeCache.set(key, v);
    }
    return v;
  }

  /** Trading days in [from, to] inclusive (date keys). */
  tradingDaysBetween(from: number, to: number): number[] {
    const out: number[] = [];
    for (let k = from; k <= to; k += DAY) if (this.isTradingDay(k)) out.push(k);
    return out;
  }
}
