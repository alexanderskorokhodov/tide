/**
 * Date keys and zone arithmetic. Pure: zone rules come in as a `ZoneRules` port, so the core
 * needs no tz database and no Intl (portable to other runtimes).
 */

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** 'YYYY-MM-DD' → date key (UTC midnight ms, used purely as a calendar key). */
export function dateKey(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

/** date key → 'YYYY-MM-DD'. */
export function isoDate(key: number): string {
  const d = new Date(key);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

/** Day of week of a date key, 0 = Sunday. */
export function weekday(key: number): number {
  return new Date(key).getUTCDay();
}

/**
 * Time-zone rules of one zone, supplied by a platform adapter (e.g. IANA rules via Intl in the
 * browser, or a tz database on another platform). The core never reads a tz database itself.
 */
export interface ZoneRules {
  readonly id: string;
  /** Offset of local wall-clock time from UTC at the given instant, ms (UTC−5 → −18 000 000). */
  offsetMs(utcMs: number): number;
}

/** UTC needs no tz database. */
export const UTC_ZONE: ZoneRules = { id: 'UTC', offsetMs: () => 0 };

export interface ZonedParts {
  y: number;
  m: number;
  d: number;
  hh: number;
  mm: number;
  ss: number;
}

export function zonedParts(utcMs: number, zone: ZoneRules): ZonedParts {
  const d = new Date(utcMs + zone.offsetMs(utcMs));
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), hh: d.getUTCHours(), mm: d.getUTCMinutes(), ss: d.getUTCSeconds() };
}

/** Wall-clock time (date key + hh:mm in the zone) → UTC instant. DST-safe for regular session hours. */
export function zonedToUtc(dayKey: number, hh: number, mm: number, zone: ZoneRules): number {
  const guess = dayKey + hh * HOUR + mm * MINUTE;
  const off1 = zone.offsetMs(guess);
  let utc = guess - off1;
  const off2 = zone.offsetMs(utc);
  if (off2 !== off1) utc = guess - off2;
  return utc;
}

/** Exchange-local date key of an instant. */
export function localDateKey(utcMs: number, zone: ZoneRules): number {
  const local = utcMs + zone.offsetMs(utcMs);
  return local - (((local % DAY) + DAY) % DAY);
}
