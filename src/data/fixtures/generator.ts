/**
 * Deterministic SYNTHETIC market data ("Demo Data"). Not real quotes, not a Twelve Data
 * capability. Same seed → identical output on every run (tests rely on this).
 *
 *  - Daily path for 2024-01-02 … DEMO_END from a seeded market factor + idiosyncratic noise,
 *    with gaps injected on the reacting session of each synthetic earnings event.
 *  - The last INTRADAY_DAYS sessions additionally have a 10-second price path (Brownian
 *    bridge from daily open to close). 1-minute bars aggregate that path; the live replay
 *    emits the same points, so reconciliation can be verified exactly.
 *  - Injected data defects: missing daily bars and an intraday provider outage.
 */
import type { Bar, Instrument, MarketEvent } from '../../core/types';
import { SessionCalendar, type CalendarSpec } from '../../core/calendar';
import { dateKey, DAY, MINUTE } from '../../core/time';

export const DEMO_TZ = 'America/New_York';
export const DEMO_START = '2024-01-02';
export const DEMO_END = '2026-12-11';
export const INTRADAY_DAYS = 30;
export const TICK_MS = 10_000;

export const DEMO_CALENDAR: CalendarSpec = {
  id: 'DEMO-XNYS',
  timezone: DEMO_TZ,
  open: '09:30',
  close: '16:00',
  weekend: [0, 6],
  holidays: [
    '2024-01-01', '2024-01-15', '2024-02-19', '2024-03-29', '2024-05-27', '2024-06-19', '2024-07-04', '2024-09-02', '2024-11-28', '2024-12-25',
    '2025-01-01', '2025-01-09', '2025-01-20', '2025-02-17', '2025-04-18', '2025-05-26', '2025-06-19', '2025-07-04', '2025-09-01', '2025-11-27', '2025-12-25',
    '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  ],
  earlyCloses: {
    '2024-07-03': '13:00', '2024-11-29': '13:00', '2024-12-24': '13:00',
    '2025-07-03': '13:00', '2025-11-28': '13:00', '2025-12-24': '13:00',
    '2026-11-27': '13:00', '2026-12-24': '13:00',
  },
  validFrom: '2024-01-01',
  validTo: '2026-12-31',
};

interface SymbolSpec {
  inst: Instrument;
  start: number;
  beta: number;
  idioVol: number;
  baseVolume: number;
  /** Daily bars deliberately absent from the provider (explicit gap demo). */
  missingDays: string[];
  /** Intraday provider outage: [date, 'HH:MM' from, 'HH:MM' to) — buckets touching it are absent. */
  outage?: [string, string, string];
}

const inst = (symbol: string, name: string, kind: Instrument['kind']): Instrument => ({
  symbol,
  name,
  exchange: 'DEMO',
  currency: 'USD',
  timezone: DEMO_TZ,
  kind,
  synthetic: true,
});

export const SYMBOLS: Record<string, SymbolSpec> = {
  'DEMO-A': {
    inst: inst('DEMO-A', 'Demo Alpha Inc. (синтетика)', 'equity'),
    start: 100,
    beta: 1.2,
    idioVol: 0.014,
    baseVolume: 4_200_000,
    missingDays: ['2025-04-29', '2026-09-15'],
    outage: ['2026-12-08', '11:02', '11:09'],
  },
  'DEMO-B': {
    inst: inst('DEMO-B', 'Demo Beta Corp. (синтетика)', 'equity'),
    start: 60,
    beta: 0.9,
    idioVol: 0.012,
    baseVolume: 2_600_000,
    missingDays: ['2026-03-10'],
  },
  'DEMO-IDX': {
    inst: inst('DEMO-IDX', 'Demo Broad Index (синтетика)', 'index'),
    start: 4000,
    beta: 1,
    idioVol: 0.002,
    baseVolume: 0,
    missingDays: [],
  },
};

/** Synthetic earnings events. timing reflects the stated publication category only. */
export const DEMO_EVENTS: MarketEvent[] = [
  ev('DEMO-A', '2024-04-25', 'amc', 'Q1 FY24'),
  ev('DEMO-A', '2024-07-25', 'bmo', 'Q2 FY24'),
  ev('DEMO-A', '2024-10-24', 'unknown', 'Q3 FY24'),
  ev('DEMO-A', '2025-01-30', 'amc', 'Q4 FY24'),
  ev('DEMO-A', '2025-04-24', 'amc', 'Q1 FY25'),
  ev('DEMO-A', '2025-07-25', 'amc', 'Q2 FY25'),
  ev('DEMO-A', '2025-10-23', 'bmo', 'Q3 FY25'),
  ev('DEMO-A', '2026-01-29', 'amc', 'Q4 FY25'),
  ev('DEMO-A', '2026-04-02', 'amc', 'Q1 FY26'),
  ev('DEMO-A', '2026-07-23', 'bmo', 'Q2 FY26'),
  ev('DEMO-A', '2026-10-29', 'amc', 'Q3 FY26'),
  ev('DEMO-B', '2025-08-06', 'amc', 'Q2 FY25'),
  ev('DEMO-B', '2025-11-05', 'bmo', 'Q3 FY25'),
  ev('DEMO-B', '2026-02-11', 'amc', 'Q4 FY25'),
  ev('DEMO-B', '2026-05-06', 'dmh', 'Q1 FY26'),
  ev('DEMO-B', '2026-08-05', 'amc', 'Q2 FY26'),
  ev('DEMO-B', '2026-11-04', 'bmo', 'Q3 FY26'),
];

function ev(symbol: string, date: string, timing: MarketEvent['timing'], label: string): MarketEvent {
  return { id: `${symbol}:earnings:${date}`, symbol, type: 'earnings', date, timing, label, source: 'Demo fixture', synthetic: true };
}

/** Overnight jump (log return) applied at the open of the reacting session, by symbol & react date. */
const EVENT_JUMPS: Record<string, Record<string, number>> = {
  'DEMO-A': {
    '2024-04-26': 0.065, '2024-07-25': -0.042, '2024-10-25': 0.03, '2025-01-31': 0.031, '2025-04-25': -0.075,
    '2025-07-28': 0.052, '2025-10-23': -0.028, '2026-01-30': 0.044, '2026-04-06': 0.081, '2026-07-23': -0.036,
    '2026-10-30': 0.058,
  },
  'DEMO-B': {
    '2025-08-07': -0.038, '2025-11-05': 0.046, '2026-02-12': 0.027, '2026-05-06': -0.051, '2026-08-06': 0.034, '2026-11-04': -0.022,
  },
};

// ---------- seeded randomness ----------
export function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rnd: () => number): () => number {
  return () => {
    const u = Math.max(1e-12, rnd());
    const v = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
}

const round2 = (x: number) => Math.round(x * 100) / 100;

// ---------- generation ----------
export const demoCalendar = new SessionCalendar(DEMO_CALENDAR);

export interface DailyPoint {
  day: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number | null;
}

let tradingDaysCache: number[] | null = null;
export function demoTradingDays(): number[] {
  if (!tradingDaysCache) tradingDaysCache = demoCalendar.tradingDaysBetween(dateKey(DEMO_START), dateKey(DEMO_END));
  return tradingDaysCache;
}

let marketCache: number[] | null = null;
function marketFactor(): number[] {
  if (!marketCache) {
    const g = gaussian(mulberry32(hashSeed('tide-demo-market-v1')));
    marketCache = demoTradingDays().map(() => 0.0003 + 0.009 * g());
  }
  return marketCache;
}

const dailyCache = new Map<string, DailyPoint[]>();
const pathCache = new Map<string, Float64Array>();

/** Full daily path (including injected defects removed later by the source). */
export function dailyPath(symbol: string): DailyPoint[] {
  const cached = dailyCache.get(symbol);
  if (cached) return cached;
  const spec = SYMBOLS[symbol];
  if (!spec) throw new Error(`Unknown demo symbol ${symbol}`);
  const days = demoTradingDays();
  const m = marketFactor();
  const g = gaussian(mulberry32(hashSeed(`tide-demo-${symbol}-daily-v1`)));
  const jumps = EVENT_JUMPS[symbol] ?? {};
  const jumpByKey = new Map(Object.entries(jumps).map(([d, j]) => [dateKey(d), j]));
  const out: DailyPoint[] = [];
  let prevClose = spec.start;
  let drift = 0; // post-event drift carried a few sessions
  for (let i = 0; i < days.length; i++) {
    const day = days[i];
    const jump = jumpByKey.get(day) ?? 0;
    const gap = 0.0035 * g() + jump;
    if (jump !== 0) drift = jump * 0.12;
    const r = spec.beta * m[i] + spec.idioVol * g() + drift;
    drift *= 0.6;
    const o = prevClose * Math.exp(gap);
    const c = o * Math.exp(r);
    const wig = Math.abs(0.006 * g());
    const wig2 = Math.abs(0.006 * g());
    const h = Math.max(o, c) * Math.exp(wig);
    const l = Math.min(o, c) * Math.exp(-wig2);
    const v = spec.baseVolume > 0 ? Math.round(spec.baseVolume * Math.exp(0.3 * g()) * (jump !== 0 ? 2.6 : 1)) : null;
    out.push({ day, o: round2(o), h: round2(h), l: round2(l), c: round2(c), v });
    prevClose = round2(c);
  }
  dailyCache.set(symbol, out);
  return out;
}

/** Is a day in the intraday window (last INTRADAY_DAYS sessions)? */
export function intradayDays(): number[] {
  const d = demoTradingDays();
  return d.slice(d.length - INTRADAY_DAYS);
}

/**
 * 10-second price path for an intraday day: points[i] = price at open + i*TICK_MS.
 * Brownian bridge in log space from the daily open to the daily close.
 */
export function tickPath(symbol: string, day: number): Float64Array {
  const key = `${symbol}@${day}`;
  const cached = pathCache.get(key);
  if (cached) return cached;
  const daily = dailyPath(symbol).find((p) => p.day === day);
  if (!daily) throw new Error('No daily point');
  const open = demoCalendar.sessionOpen(day);
  const close = demoCalendar.sessionClose(day);
  const n = Math.round((close - open) / TICK_MS);
  const g = gaussian(mulberry32(hashSeed(`tide-demo-${symbol}-ticks-${day}`)));
  const sigma = (SYMBOLS[symbol].idioVol + 0.006) / Math.sqrt(n) * 1.1;
  const w = new Float64Array(n);
  for (let i = 1; i < n; i++) w[i] = w[i - 1] + sigma * g();
  const lo = Math.log(daily.o);
  const total = Math.log(daily.c) - lo;
  const pts = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const f = n > 1 ? i / (n - 1) : 1;
    pts[i] = round2(Math.exp(lo + f * total + (w[i] - f * w[n - 1])));
  }
  pts[0] = daily.o;
  pts[n - 1] = daily.c;
  pathCache.set(key, pts);
  return pts;
}

/** Official 1-minute bars of an intraday day, built from the 10s path (complete day). */
export function minuteBars(symbol: string, day: number): Bar[] {
  const pts = tickPath(symbol, day);
  const open = demoCalendar.sessionOpen(day);
  const daily = dailyPath(symbol).find((p) => p.day === day)!;
  const perMin = MINUTE / TICK_MS;
  const minutes = Math.ceil(pts.length / perMin);
  const out: Bar[] = [];
  // U-shaped volume profile
  const weights: number[] = [];
  const vr = mulberry32(hashSeed(`tide-demo-${symbol}-vol-${day}`));
  for (let k = 0; k < minutes; k++) {
    const x = k / Math.max(1, minutes - 1);
    weights.push((1 + 2.2 * Math.pow(2 * x - 1, 2)) * Math.exp(0.55 * (vr() + vr() + vr() - 1.5)));
  }
  const wsum = weights.reduce((a, b) => a + b, 0);
  for (let k = 0; k < minutes; k++) {
    const s = k * perMin;
    const e = Math.min(pts.length, s + perMin);
    let h = -Infinity;
    let l = Infinity;
    for (let i = s; i < e; i++) {
      if (pts[i] > h) h = pts[i];
      if (pts[i] < l) l = pts[i];
    }
    const v = daily.v === null ? null : Math.round((daily.v * weights[k]) / wsum);
    out.push({ t: open + k * MINUTE, o: pts[s], h, l, c: pts[e - 1], v });
  }
  return out;
}

/** Day key helper re-export for the source. */
export { DAY };
