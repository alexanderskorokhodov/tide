import { describe, expect, it } from 'vitest';
import { SessionCalendar, extendWithHistory } from '../src/core/calendar';
import { alignEvent } from '../src/core/events';
import { eventMetrics, matchSimilar, matchStatement, median, revenueGrowth, stdev, typeMetrics } from '../src/core/eventEngine';
import { dateKey, isoDate } from '../src/core/time';
import type { Bar, MarketEvent, QuarterStatement } from '../src/core/types';
import { XNYS } from '../src/data/calendars';
import { analystEvents, companyWord, filingEvents, insiderEvents, pressEvents, statements } from '../src/data/twelveDataSource';
import { ianaZone } from '../src/platform/zone';

const cal = new SessionCalendar(XNYS, ianaZone(XNYS.timezone));

/** Trading sessions from `from`, n of them, with close = f(i). */
function series(from: string, n: number, close: (i: number) => number, open?: (i: number) => number, vol = 1000): Bar[] {
  const out: Bar[] = [];
  let d = dateKey(from);
  if (!cal.isTradingDay(d)) d = cal.nextTradingDay(d);
  for (let i = 0; i < n; i++) {
    const c = close(i);
    const o = open ? open(i) : c;
    out.push({ t: d, o, h: Math.max(o, c), l: Math.min(o, c), c, v: vol });
    d = cal.nextTradingDay(d);
  }
  return out;
}
const at = (bars: Bar[], iso: string) => bars.findIndex((b) => b.t === dateKey(iso));
const ev = (over: Partial<MarketEvent>): MarketEvent => ({ id: over.id ?? 'e', symbol: 'X', type: 'earnings', date: '2026-11-02', timing: 'amc', source: 't', ...over });

describe('event engine · session matching per type', () => {
  it('dividend and split: ex/effective date is the reaction session, base = previous close', () => {
    const d = alignEvent(ev({ type: 'dividend', date: '2026-11-10', timing: 'bmo' }), cal);
    expect(d.ok && [isoDate(d.base), isoDate(d.react)]).toEqual(['2026-11-09', '2026-11-10']);
    const s = alignEvent(ev({ type: 'split', date: '2020-08-31', timing: 'bmo' }), cal);
    expect(s.ok && [isoDate(s.base), isoDate(s.react)]).toEqual(['2020-08-28', '2020-08-31']);
  });
  it('unknown time (insider, analyst, filing): base = close before that day; weekend → next session', () => {
    const a = alignEvent(ev({ type: 'analyst', date: '2026-11-11', timing: 'unknown' }), cal);
    expect(a.ok && [isoDate(a.base), isoDate(a.react)]).toEqual(['2026-11-10', '2026-11-11']);
    const w = alignEvent(ev({ type: 'insider', date: '2026-11-14', timing: 'unknown' }), cal); // Saturday
    expect(w.ok && [isoDate(w.base), isoDate(w.react)]).toEqual(['2026-11-13', '2026-11-16']);
    // earnings with unknown time stay excluded (no assumption about BMO/AMC)
    expect(alignEvent(ev({ timing: 'unknown' }), cal).ok).toBe(false);
  });
});

describe('event engine · formulas', () => {
  // 80 flat-ish sessions, then the event: base close 100, reaction open 105, close 102
  const daily = series('2026-07-01', 100, (i) => 100 + (i % 2 ? 0.5 : -0.5), undefined, 1000);
  const evDate = isoDate(daily[80].t);
  daily[80] = { ...daily[80], c: 100, o: 100 };
  daily[81] = { ...daily[81], o: 105, c: 102, v: 3000 };
  daily[84] = { ...daily[84], c: 103 };
  const bench = series('2026-07-01', 100, () => 500);
  bench[81] = { ...bench[81], c: 505 }; // +1 % market move in the reaction session
  bench[84] = { ...bench[84], c: 510 };

  it('R₀, gap, intra-session, drift, AR₀, BHAR, σ, z and volume ratio', () => {
    const r = eventMetrics(ev({ date: evDate, timing: 'amc' }), daily, cal, { bench: { symbol: 'SPY', bars: bench } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const m = r.m;
    expect(m.r0).toBeCloseTo(2, 10); // (102 − 100)/100
    expect(m.gap).toBeCloseTo(5, 10); // (105 − 100)/100
    expect(m.intra).toBeCloseTo((100 * (102 - 105)) / 105, 10);
    expect(m.horizonReached).toBe(3);
    expect(m.rN).toBeCloseTo(3, 10); // (103 − 100)/100
    expect(m.benchmark).toEqual({ symbol: 'SPY', r0: 1, rN: 2 });
    expect(m.ar0).toBeCloseTo(1, 10); // 2 − 1
    expect(m.bharN).toBeCloseTo(1, 10); // 3 − 2
    expect(m.sigmaN).toBe(60);
    expect(m.sigma).toBeGreaterThan(0.9); // ±1 % alternating moves
    expect(m.z).toBeCloseTo(m.ar0! / m.sigma!, 10);
    expect(m.volumeRatio).toBeCloseTo(3, 10); // 3000 / median 1000
  });

  it('no benchmark → z uses R₀ and raw volatility; missing bars → null, never extrapolated', () => {
    const r = eventMetrics(ev({ date: evDate, timing: 'amc' }), daily, cal);
    expect(r.ok && r.m.benchmark).toBeNull();
    expect(r.ok && r.m.z).toBeCloseTo(r.ok ? r.m.r0! / r.m.sigma! : 0, 10);
    const cut = daily.slice(0, 82);
    const c = eventMetrics(ev({ date: evDate, timing: 'amc' }), cut, cal);
    expect(c.ok && c.m.horizonReached).toBeNull();
    expect(c.ok && c.m.rN).toBeNull();
    expect(eventMetrics(ev({ date: '2026-07-01' }), daily.slice(10), cal).ok).toBe(false);
  });

  it('dividend: expected gap −D/C₋₁ and the gap left after removing it; change vs previous payout', () => {
    const prev = ev({ id: 'p', type: 'dividend', date: '2026-08-10', details: { kind: 'dividend', amount: 0.25, currency: 'USD' } });
    const cur = ev({ id: 'c', type: 'dividend', date: '2026-11-10', details: { kind: 'dividend', amount: 0.27, currency: 'USD' } });
    const t = typeMetrics(cur, 270, -0.5, [prev, cur]);
    expect(t?.type).toBe('dividend');
    if (t?.type !== 'dividend') return;
    expect(t.yieldPct).toBeCloseTo(0.1, 10); // 0.27 / 270
    expect(t.expectedGap).toBeCloseTo(-0.1, 10);
    expect(t.residualGap).toBeCloseTo(-0.4, 10); // −0.5 + 0.1
    expect(t.changePct).toBeCloseTo(8, 10); // 0.27 / 0.25 − 1
  });

  it('split: 4-for-1 would be −75 % unadjusted; a small gap means adjusted history', () => {
    const t = typeMetrics(ev({ type: 'split', details: { kind: 'split', description: '4-for-1 split', fromFactor: 4, toFactor: 1 } }), 500, 0.3, []);
    expect(t).toEqual({ type: 'split', ratio: 0.25, unadjustedGap: -75, adjustedHistory: true });
    const rev = typeMetrics(ev({ type: 'split', details: { kind: 'split', description: '1-for-5 split', fromFactor: 1, toFactor: 5 } }), 1, 390, []);
    expect(rev).toMatchObject({ ratio: 5, unadjustedGap: 400, adjustedHistory: false });
  });

  it('analyst: target change and target vs the previous close', () => {
    const t = typeMetrics(ev({ type: 'analyst', details: { kind: 'analyst', firm: 'F', action: 'Upgrade', direction: 'up', ratingFrom: 'Hold', ratingTo: 'Buy', targetFrom: 300, targetTo: 360 } }), 320, null, []);
    expect(t).toEqual({ type: 'analyst', targetChangePct: 20, upsidePct: 12.5 });
  });

  it('stdev (n−1) and median', () => {
    expect(stdev([1, -1, 1, -1])).toBeCloseTo(Math.sqrt(4 / 3), 12);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});

describe('event engine · matching', () => {
  it('income statement ↔ release: latest quarter ended before the release, within 100 days; YoY growth', () => {
    const st: QuarterStatement[] = statements([
      { fiscal_date: '2026-09-30', quarter: 4, year: 2026, sales: 114_477e6, net_income: 30_711e6 },
      { fiscal_date: '2026-06-30', quarter: 3, year: 2026, sales: 100e9, net_income: 20e9 },
      { fiscal_date: '2025-09-30', quarter: 4, year: 2025, sales: 102_466e6, net_income: 27e9 },
    ]);
    const m = matchStatement('2026-11-02', st);
    expect(m?.fiscalDate).toBe('2026-09-30');
    expect(m?.revenueYearAgo).toBe(102_466e6);
    expect(revenueGrowth(m)).toBeCloseTo((100 * (114_477 - 102_466)) / 102_466, 10);
    expect(matchStatement('2026-07-30', st)?.fiscalDate).toBe('2026-06-30');
    expect(matchStatement('2027-03-01', st)).toBeNull(); // > 100 days after the last quarter
    expect(matchStatement('2026-09-30', st)?.fiscalDate).toBe('2026-06-30'); // quarter end itself is not "before"
  });

  it('similar events: same sign of the surprise, nearest |Δ|, only earlier events', () => {
    // weekdays from 2018 (holidays before 2020 unknown to `series`, it walks the XNYS rules ≥ 2020 only)
    const daily: Bar[] = [];
    for (let k = dateKey('2018-01-02'), i = 0; k < dateKey('2021-12-31'); k += 86_400_000) {
      const wd = new Date(k).getUTCDay();
      if (wd === 0 || wd === 6 || (k >= dateKey('2020-01-01') && !cal.isTradingDay(k))) continue;
      const c = 100 + i++ * 0.01;
      daily.push({ t: k, o: c, h: c, l: c, c, v: 1 });
    }
    const mk = (id: string, date: string, act: number, est: number): MarketEvent =>
      ev({ id, date, figures: { epsActual: act, epsEstimate: est, currency: 'USD' } });
    const all = [
      mk('a', '2019-01-29', 1.1, 1.0), // +10 %
      mk('b', '2019-04-30', 1.03, 1.0), // +3 %
      mk('c', '2019-07-30', 0.9, 1.0), // −10 % (other sign)
      mk('d', '2019-10-30', 1.05, 1.0), // +5 %
      mk('t', '2020-01-28', 1.04, 1.0), // target +4 %
      mk('z', '2020-04-30', 1.04, 1.0), // later: never used
    ];
    // the published calendar starts in 2020: older sessions come from the daily history itself
    expect(alignEvent(all[0], cal).ok).toBe(false);
    const hist = new SessionCalendar(extendWithHistory(XNYS, daily.map((b) => b.t)), ianaZone(XNYS.timezone));
    expect(alignEvent(all[0], hist).ok).toBe(true);
    const sm = matchSimilar(all[4], all, (e) => eventMetrics(e, daily, hist), 2);
    expect(sm?.feature.value).toBeCloseTo(4, 10);
    expect(sm?.neighbours.map((n) => n.ev.id)).toEqual(['d', 'b']); // |5−4| = |3−4|: ties → newer first
    expect(sm?.n).toBe(2);
    expect(sm?.up).toBe(2);
  });

  it('similar events: one neighbour per reaction session, never the target session itself', () => {
    const daily = series('2026-01-02', 200, (i) => 100 + i * 0.1);
    const an = (id: string, date: string): MarketEvent =>
      ev({ id, type: 'analyst', date, timing: 'unknown', details: { kind: 'analyst', firm: id, action: 'Maintains', direction: 'flat', ratingFrom: 'Buy', ratingTo: 'Buy', targetFrom: null, targetTo: null } });
    // five ratings in one session (after a report), one earlier, and the target
    const all = [an('a1', '2026-03-03'), an('b1', '2026-05-05'), an('b2', '2026-05-05'), an('b3', '2026-05-05'), an('t0', '2026-06-02')];
    const sm = matchSimilar(all[4], all, (e) => eventMetrics(e, daily, cal), 5);
    expect(sm?.neighbours.map((n) => n.ev.id)).toHaveLength(2);
    expect(new Set(sm?.neighbours.map((n) => n.m.reactDay)).size).toBe(2);
  });
});

describe('calendar from history', () => {
  it('before the published range, weekdays without a daily bar become holidays', () => {
    const keys = [] as number[];
    for (let k = dateKey('2019-11-01'); k < dateKey('2020-01-10'); k += 86_400_000) {
      const wd = new Date(k).getUTCDay();
      if (wd === 0 || wd === 6 || isoDate(k) === '2019-11-28' || isoDate(k) === '2019-12-25') continue; // Thanksgiving, Christmas
      keys.push(k);
    }
    const spec = extendWithHistory(XNYS, keys);
    expect(spec.validFrom).toBe('2019-11-01');
    expect(spec.holidays).toEqual(expect.arrayContaining(['2019-11-28', '2019-12-25']));
    const c = new SessionCalendar(spec, ianaZone(spec.timezone));
    expect(isoDate(c.nextTradingDay(dateKey('2019-11-27')))).toBe('2019-11-29');
    expect(extendWithHistory(XNYS, keys.slice(0, 5))).toBe(XNYS); // too little history: unchanged
  });
});

describe('Twelve Data event mapping', () => {
  it('insider filings grouped by day; direction only from open-market sales/purchases', () => {
    const evs = insiderEvents('AAPL', [
      { full_name: 'A', position: 'Officer', date_reported: '2026-12-08', is_direct: true, shares: 10, value: 1000, description: 'Sale at price 100 per share.' },
      { full_name: 'B', position: 'Director', date_reported: '2026-12-08', is_direct: true, shares: 5, value: 500, description: 'Purchase at price 100 per share.' },
      { full_name: 'C', position: 'CEO', date_reported: '2026-12-01', is_direct: false, shares: 100, value: 0, description: 'Stock Award(Grant) at price 0.00 per share.' },
    ]);
    expect(evs.map((e) => [e.date, e.details?.kind === 'insider' && e.details.side])).toEqual([
      ['2026-12-08', 'mixed'],
      ['2026-12-01', 'other'],
    ]);
  });

  it('analyst direction: labelled up/down, else rating rank, else price target', () => {
    const evs = analystEvents('AAPL', [
      { date: '2026-11-11', firm: 'F1', rating_change: 'Upgrade', rating_current: 'Buy', rating_prior: 'Hold' },
      { date: '2026-11-10', firm: 'F2', rating_change: 'Maintains', rating_current: 'Overweight', rating_prior: 'Overweight', price_target_current: 300, price_target_prior: 320 },
      { date: '2026-11-09', firm: 'F3', rating_change: 'Initiates', rating_current: 'Neutral', rating_prior: null },
    ]);
    expect(evs.map((e) => e.details?.kind === 'analyst' && e.details.direction)).toEqual(['up', 'down', 'flat']);
    expect(evs.every((e) => e.timing === 'unknown')).toBe(true);
  });

  it('press: keeps releases about the company only; timing from the release instant', () => {
    const rows = [
      { id: '1', datetime: '2026-12-03T14:57:00Z', title: 'Qtonic Quantum Corp Adds Retired General', body: '<p>… mentions Apple …</p>' },
      { id: '2', datetime: '2026-10-30T20:30:00Z', title: 'Apple reports fourth quarter results', body: '' },
      { id: '3', datetime: '2026-10-30T12:00:00Z', title: 'Partner deal', body: 'Acme (NASDAQ: AAPL) and …' },
    ];
    const evs = pressEvents('AAPL', companyWord('Apple Inc.'), rows, cal);
    expect(evs.map((e) => [e.id, e.date, e.timing])).toEqual([
      ['AAPL:press:2', '2026-10-30', 'amc'], // 16:30 New York
      ['AAPL:press:3', '2026-10-30', 'bmo'], // 08:00 New York
    ]);
  });

  it('SEC filings: date only (time unknown), link only to sec.gov', () => {
    const evs = filingEvents('AAPL', [
      { filed_at: 1761782400, form_type: '8-K', files: [{ name: 'a.htm', type: '8-K', url: 'https://www.sec.gov/ix?doc=/a.htm' }] },
      { filed_at: 1761782400, form_type: '10-Q', filing_url: 'https://evil.example/x' },
    ]);
    expect(evs.map((e) => [e.date, e.timing, e.details?.kind === 'filing' && e.details.url])).toEqual([
      ['2025-10-30', 'unknown', 'https://www.sec.gov/ix?doc=/a.htm'],
      ['2025-10-30', 'unknown', null],
    ]);
  });
});

void at;
