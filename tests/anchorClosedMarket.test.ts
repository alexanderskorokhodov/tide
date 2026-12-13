// Fixed-anchor base when a compared market is CLOSED at the base instant (weekend, overnight).
// Non-trading time is normal: the price observable at that instant is the series' last close
// before it (as-of). A missing bar inside the series' own session is a gap and is never bridged.
// Expected values are written by hand from the calendars (XNYS 09:30–16:00 ET = 14:30–21:00 UTC
// in December; crypto 24×7 UTC).
import { describe, expect, it } from 'vitest';
import { SessionCalendar } from '../src/core/calendar';
import { CRYPTO_24X7, XNYS } from '../src/data/calendars';
import { ianaZone } from '../src/platform/zone';
import { commonBase, lastClosedBar, makeAnchor, resolveAnchor } from '../src/core/normalize';
import type { Bar } from '../src/core/types';

const nyse = new SessionCalendar(XNYS, ianaZone(XNYS.timezone));
const crypto = new SessionCalendar(CRYPTO_24X7, ianaZone(CRYPTO_24X7.timezone));
const U = (d: number, h: number, m: number) => Date.UTC(2026, 11, d, h, m); // December 2026
const D = (d: number) => Date.UTC(2026, 11, d);
const bar = (t: number, c: number): Bar => ({ t, o: c, h: c, l: c, c, v: null });

// Fri 11 Dec close 16:00 ET = 21:00 UTC; Sun 13 Dec; Mon 14 Dec opens 14:30 UTC.
const btc1m = [bar(U(11, 20, 58), 90_000), bar(U(11, 20, 59), 90_100), bar(U(13, 11, 56), 91_000), bar(U(13, 11, 57), 91_200), bar(U(14, 15, 0), 92_000)];
const aapl1m = [bar(U(11, 20, 57), 270), bar(U(11, 20, 58), 271), bar(U(11, 20, 59), 272), bar(U(14, 14, 30), 280), bar(U(14, 14, 59), 281)];
const msft1m = [bar(U(11, 20, 58), 480), bar(U(11, 20, 59), 482), bar(U(14, 14, 30), 490)];
const policy1m = { interval: '1min' as const, calendars: [crypto, nyse, nyse] };

describe('closed market at the base instant → last close before it (as-of)', () => {
  it('BTC anchored on Sunday 11:57 UTC: AAPL and MSFT use Friday 15:59 ET bar (close 16:00), not Monday', () => {
    const t = U(13, 11, 57);
    const cb = commonBase([btc1m, aapl1m, msft1m], t, 0, policy1m);
    expect(cb).toEqual({ ok: true, barT: t, bases: [91_200, 272, 482], shifted: false, asOf: [null, U(11, 20, 59), U(11, 20, 59)] });
  });

  it('strict without calendars (previous behaviour): no common base', () => {
    const cb = commonBase([btc1m, aapl1m, msft1m], U(13, 11, 57));
    expect(cb.ok).toBe(false);
  });

  it('a gap inside the series’ own session is not bridged (market open at the base instant)', () => {
    // Mon 14 Dec 15:00 UTC = 10:00 ET: AAPL trades, its 15:00 bar is missing → no as-of from 14:59
    const cb = commonBase([btc1m, aapl1m], U(14, 15, 0), 0, { interval: '1min', calendars: [crypto, nyse] });
    expect(cb.ok).toBe(false);
  });

  it('a missing last bar before the close is not bridged either (expected bar absent)', () => {
    const aaplNoLast = aapl1m.filter((b) => b.t !== U(11, 20, 59));
    const cb = commonBase([btc1m, aaplNoLast], U(13, 11, 57), 0, { interval: '1min', calendars: [crypto, nyse] });
    expect(cb.ok).toBe(false);
  });

  it('overnight (after the close on a trading day) uses that day’s last bar', () => {
    const btc = [bar(U(15, 3, 0), 93_000)]; // Tue 03:00 UTC = Mon 22:00 ET
    const aapl = [bar(U(14, 20, 58), 283), bar(U(14, 20, 59), 284), bar(U(15, 14, 30), 290)];
    const cb = commonBase([btc, aapl], U(15, 3, 0), 0, { interval: '1min', calendars: [crypto, nyse] });
    expect(cb).toEqual({ ok: true, barT: U(15, 3, 0), bases: [93_000, 284], shifted: false, asOf: [null, U(14, 20, 59)] });
  });

  it('daily: BTC Sunday and Saturday → AAPL Friday daily close; never the following Monday', () => {
    const btc = [bar(D(11), 90_000), bar(D(12), 90_500), bar(D(13), 91_000), bar(D(14), 92_000)];
    const aapl = [bar(D(10), 268), bar(D(11), 272), bar(D(14), 280)];
    const pol = { interval: '1day' as const, calendars: [crypto, nyse] };
    expect(commonBase([btc, aapl], D(13), 0, pol)).toEqual({ ok: true, barT: D(13), bases: [91_000, 272], shifted: false, asOf: [null, D(11)] });
    expect(commonBase([btc, aapl], D(12), 0, pol)).toEqual({ ok: true, barT: D(12), bases: [90_500, 272], shifted: false, asOf: [null, D(11)] });
    // Monday: AAPL has its own bar → exact, no as-of
    expect(commonBase([btc, aapl], D(14), 0, pol)).toEqual({ ok: true, barT: D(14), bases: [92_000, 280], shifted: false, asOf: [null, null] });
  });
});

describe('primary market closed at the anchor instant (anchor picked on a 24×7 chart)', () => {
  it('1min: a Sunday 11:57 UTC anchor resolves on AAPL to Friday’s last bar, flagged asOf', () => {
    const anchor = makeAnchor(U(13, 11, 57), '1min', crypto);
    expect(resolveAnchor(anchor, '1min', nyse)).toEqual({ ok: true, barT: U(11, 20, 59), asOf: true });
    // on the 24×7 calendar it is exact
    expect(resolveAnchor(anchor, '1min', crypto)).toEqual({ ok: true, barT: U(13, 11, 57) });
  });

  it('1day: a Sunday daily anchor resolves on AAPL daily to Friday', () => {
    const anchor = makeAnchor(D(13), '1day', crypto);
    expect(resolveAnchor(anchor, '1day', nyse)).toEqual({ ok: true, barT: D(11), asOf: true });
  });

  it('an intraday anchor is still not represented by a daily candle (unchanged rule)', () => {
    const anchor = makeAnchor(U(13, 11, 57), '1min', crypto);
    expect(resolveAnchor(anchor, '1day', nyse).ok).toBe(false);
  });

  it('lastClosedBar is null while the market is open (a bar in progress is not replaced by an older one)', () => {
    expect(lastClosedBar(U(14, 15, 0), '1min', nyse)).toBeNull();
    expect(lastClosedBar(U(13, 11, 58), '1min', nyse)).toBe(U(11, 20, 59));
  });
});
