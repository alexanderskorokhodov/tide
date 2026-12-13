// Data presence (ADR-0018): a time without a bar is either a CLOSED market (snap to the last close
// before it, silently or with a neutral note) or DATA MISSING while the market was open (an honest,
// distinct state — never snapped over). Expected values are written by hand from XNYS
// (09:30–16:00 ET = 14:30–21:00 UTC in December 2026) and the 24×7 crypto calendar.
import { describe, expect, it } from 'vitest';
import { SessionCalendar } from '../src/core/calendar';
import { CRYPTO_24X7, XNYS } from '../src/data/calendars';
import { ianaZone } from '../src/platform/zone';
import { expectedBarAt, firstExpectedAtOrAfter, lastSessionBarBefore, resolveBarAt, resolveRange } from '../src/core/market-data';
import type { Bar } from '../src/core/types';

const nyse = new SessionCalendar(XNYS, ianaZone(XNYS.timezone));
const crypto = new SessionCalendar(CRYPTO_24X7, ianaZone(CRYPTO_24X7.timezone));
const U = (d: number, h: number, m: number) => Date.UTC(2026, 11, d, h, m); // December 2026
const D = (d: number) => Date.UTC(2026, 11, d);
const bar = (t: number, c = 100): Bar => ({ t, o: c, h: c, l: c, c, v: null });

// Thu 10, Fri 11 (trading), Sat 12, Sun 13 (weekend), Mon 14 (trading); Fri 25 Dec is a holiday.
const daily = [D(9), D(10), D(11), D(14), D(15)].map((t) => bar(t));
const min1 = [U(11, 20, 57), U(11, 20, 58), U(11, 20, 59), U(14, 14, 30), U(14, 14, 31), U(14, 14, 33)].map((t) => bar(t));

describe('calendar arithmetic', () => {
  it('expected bar: none on weekends / outside the session', () => {
    expect(expectedBarAt(D(12), '1day', nyse)).toBeNull();
    expect(expectedBarAt(D(11), '1day', nyse)).toBe(D(11));
    expect(expectedBarAt(U(13, 12, 0), '1min', nyse)).toBeNull();
    expect(expectedBarAt(U(14, 14, 30, ), '1min', nyse)).toBe(U(14, 14, 30));
    expect(expectedBarAt(U(14, 14, 31) + 20_000, '1min', nyse)).toBe(U(14, 14, 31)); // inside the bucket
    expect(expectedBarAt(U(13, 12, 0), '1min', crypto)).toBe(U(13, 12, 0)); // 24×7
  });

  it('last session bar before a closed moment: Friday’s last bar, never Monday', () => {
    expect(lastSessionBarBefore(U(13, 12, 0), '1min', nyse)).toBe(U(11, 20, 59));
    expect(lastSessionBarBefore(U(14, 9, 0), '1min', nyse)).toBe(U(11, 20, 59)); // Monday pre-market
    expect(lastSessionBarBefore(U(14, 22, 0), '1min', nyse)).toBe(U(14, 20, 59)); // Monday evening
    expect(lastSessionBarBefore(U(14, 22, 0), '5min', nyse)).toBe(U(14, 20, 55));
    expect(lastSessionBarBefore(D(13), '1day', nyse)).toBe(D(11));
    expect(lastSessionBarBefore(D(25), '1day', nyse)).toBe(D(24)); // Christmas
    expect(lastSessionBarBefore(U(14, 15, 0), '1min', nyse)).toBeNull(); // open: not a closed-market case
  });

  it('first expected bar at or after a moment', () => {
    expect(firstExpectedAtOrAfter(U(13, 12, 0), '1min', nyse)).toBe(U(14, 14, 30));
    expect(firstExpectedAtOrAfter(D(12), '1day', nyse)).toBe(D(14));
  });
});

describe('resolveBarAt: market closed → snap to the last close before it', () => {
  it('Sunday on daily → Friday’s bar, flagged market-closed', () => {
    expect(resolveBarAt(daily, D(13), '1day', nyse)).toEqual({ kind: 'market-closed', index: 2, barT: D(11), at: D(13) });
  });

  it('Sunday noon on 1min → Friday 15:59 ET bar (closes 16:00)', () => {
    expect(resolveBarAt(min1, U(13, 12, 0), '1min', nyse)).toEqual({ kind: 'market-closed', index: 2, barT: U(11, 20, 59), at: U(13, 12, 0) });
  });

  it('Monday pre-market → still Friday (no look-ahead to Monday’s open)', () => {
    const r = resolveBarAt(min1, U(14, 13, 0), '1min', nyse);
    expect(r).toMatchObject({ kind: 'market-closed', barT: U(11, 20, 59) });
  });

  it('an existing bar is exact', () => {
    expect(resolveBarAt(min1, U(14, 14, 31), '1min', nyse)).toEqual({ kind: 'exact', index: 4, barT: U(14, 14, 31) });
  });

  it('24×7 crypto on Sunday: there IS a session, so no bar means missing, not closed', () => {
    const btc = [bar(U(13, 11, 58)), bar(U(13, 12, 1))];
    expect(resolveBarAt(btc, U(13, 12, 0), '1min', crypto)).toEqual({ kind: 'missing', at: U(13, 12, 0), expectedT: U(13, 12, 0), earlierIndex: 0 });
  });
});

describe('resolveBarAt: data missing while the market was open → never snapped over', () => {
  it('a gap inside Monday’s session (14:32 absent) is missing, with only a proposal', () => {
    expect(resolveBarAt(min1, U(14, 14, 32), '1min', nyse)).toEqual({ kind: 'missing', at: U(14, 14, 32), expectedT: U(14, 14, 32), earlierIndex: 4 });
  });

  it('weekend, but Friday’s closing bar is absent: missing (expected bar), not closed', () => {
    const noLast = min1.filter((b) => b.t !== U(11, 20, 59));
    expect(resolveBarAt(noLast, U(13, 12, 0), '1min', nyse)).toEqual({ kind: 'missing', at: U(13, 12, 0), expectedT: U(11, 20, 59), earlierIndex: 1 });
  });

  it('a trading day absent from daily history is missing', () => {
    const noThu = daily.filter((b) => b.t !== D(10));
    expect(resolveBarAt(noThu, D(10), '1day', nyse)).toMatchObject({ kind: 'missing', expectedT: D(10), earlierIndex: 0 });
  });

  it('outside the loaded history: not-loaded (page first), never snapped', () => {
    expect(resolveBarAt(min1, U(10, 15, 0), '1min', nyse)).toMatchObject({ kind: 'not-loaded', side: 'before' });
    expect(resolveBarAt(min1, U(14, 15, 0), '1min', nyse)).toMatchObject({ kind: 'not-loaded', side: 'after', expectedT: U(14, 15, 0) });
    expect(resolveBarAt([], D(13), '1day', nyse)).toMatchObject({ kind: 'not-loaded', side: 'empty' });
  });

  it('a date the calendar does not cover cannot be decided', () => {
    const old = [bar(Date.UTC(1990, 0, 2)), bar(Date.UTC(1990, 0, 4))];
    expect(resolveBarAt(old, Date.UTC(1990, 0, 6), '1day', nyse)).toMatchObject({ kind: 'unknown-session', earlierIndex: 1 });
  });
});

describe('resolveRange: a restored / jumped-to window', () => {
  it('a window with bars is used as is', () => {
    expect(resolveRange(daily, D(10), D(14), '1day', nyse)).toEqual({ kind: 'has-data', i0: 1, i1: 3 });
  });

  it('a weekend-only window (no session at all) → the last session before it', () => {
    expect(resolveRange(daily, D(12), D(13), '1day', nyse)).toEqual({ kind: 'market-closed', index: 2, barT: D(11) });
    expect(resolveRange(min1, U(12, 10, 0), U(13, 22, 0), '1min', nyse)).toEqual({ kind: 'market-closed', index: 2, barT: U(11, 20, 59) });
  });

  it('a window with a session but no bars is missing', () => {
    const noMon = min1.filter((b) => b.t < U(14, 0, 0) || b.t > U(14, 14, 32));
    expect(resolveRange(noMon, U(14, 14, 30), U(14, 14, 32), '1min', nyse)).toEqual({ kind: 'missing', expectedT: U(14, 14, 30), earlierIndex: 2 });
  });

  it('a window before the loaded history is not-loaded', () => {
    expect(resolveRange(daily, D(1), D(4), '1day', nyse)).toMatchObject({ kind: 'not-loaded', side: 'before' });
  });
});
