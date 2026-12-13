/**
 * Date-key and timezone helpers. Uses only the ECMAScript Intl API (available in browsers,
 * Node and other JS runtimes) — no DOM. Timezones are IANA names, never fixed offsets.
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

const dtfCache = new Map<string, Intl.DateTimeFormat>();
function partsFormatter(tz: string): Intl.DateTimeFormat {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    dtfCache.set(tz, f);
  }
  return f;
}

export interface ZonedParts {
  y: number;
  m: number;
  d: number;
  hh: number;
  mm: number;
  ss: number;
}

export function zonedParts(utcMs: number, tz: string): ZonedParts {
  const parts = partsFormatter(tz).formatToParts(new Date(utcMs));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return { y: get('year'), m: get('month'), d: get('day'), hh: get('hour') % 24, mm: get('minute'), ss: get('second') };
}

/** Offset (ms) of tz relative to UTC at the given instant. */
export function tzOffset(utcMs: number, tz: string): number {
  const p = zonedParts(utcMs, tz);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** Wall-clock time (date key + hh:mm in tz) → UTC instant. DST-safe for regular session hours. */
export function zonedToUtc(dayKey: number, hh: number, mm: number, tz: string): number {
  const guess = dayKey + hh * HOUR + mm * MINUTE;
  const off1 = tzOffset(guess, tz);
  let utc = guess - off1;
  const off2 = tzOffset(utc, tz);
  if (off2 !== off1) utc = guess - off2;
  return utc;
}

/** Exchange-local date key of an instant. */
export function localDateKey(utcMs: number, tz: string): number {
  const p = zonedParts(utcMs, tz);
  return Date.UTC(p.y, p.m - 1, p.d);
}
