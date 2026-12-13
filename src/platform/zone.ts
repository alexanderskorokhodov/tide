/**
 * Browser/JS-runtime implementation of the core's ZoneRules port: IANA rules through Intl.
 * Lives in an adapter so the domain stays free of platform time-zone databases.
 */
import { UTC_ZONE, type ZoneRules } from '../core/shared';

const cache = new Map<string, ZoneRules>();

export function ianaZone(tz: string): ZoneRules {
  if (tz === 'UTC') return UTC_ZONE;
  let z = cache.get(tz);
  if (!z) {
    const f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    z = {
      id: tz,
      offsetMs(utcMs: number): number {
        const parts = f.formatToParts(new Date(utcMs));
        const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
        const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
        return asUtc - Math.floor(utcMs / 1000) * 1000;
      },
    };
    cache.set(tz, z);
  }
  return z;
}
