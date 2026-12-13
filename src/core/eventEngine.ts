/**
 * Event engine (domain/research): a small, local event-study calculator.
 *
 *  1. Matching an event to sessions — `alignEvent` (base session −1 and reaction session 0).
 *  2. Reaction metrics, each with an explicit formula (C = close, O = open, b = base session −1):
 *       R₀    = 100·(C₀ − C_b)/C_b                         close-to-close reaction
 *       Gap   = 100·(O₀ − C_b)/C_b                         overnight gap
 *       Intra = 100·(C₀ − O₀)/O₀                           in-session move
 *       R_N   = 100·(C_N − C_b)/C_b                        drift to session +N
 *       AR₀   = R₀ − R₀(benchmark)                         market-adjusted (abnormal) reaction, p.p.
 *       BHAR_N= R_N − R_N(benchmark)                       buy-and-hold abnormal return to +N, p.p.
 *       σ     = stdev(r_i), r_i = 100·(C_i − C_{i−1})/C_{i−1}, L sessions ending at b
 *               (of r_i − r_i(benchmark) when a benchmark is given: residual volatility)
 *       z     = AR₀/σ (or R₀/σ without benchmark)          size of the move in "normal days"
 *       VolX  = V₀ / median(V_{b−19..b})                   volume vs the usual
 *  3. Matching similar events — nearest previous events of the same symbol and type by a
 *     numeric feature (e.g. EPS surprise %), with a base rate over their reactions.
 *
 * Pure: no DOM, no clock, no network. Missing data → null, never an interpolated value.
 */
import type { Bar, MarketEvent, QuarterStatement } from './shared';
import { dateKey } from './shared';
import type { SessionCalendar } from './market-data';
import { indexOfTime } from './market-data';
import { pctChange } from './normalize';
import { alignEvent, epsSurprise } from './events';

export const ENGINE_DEFAULTS = {
  /** Sessions of history used for σ (before and including the base session). */
  volWindow: 60,
  /** Sessions used for the median volume. */
  volumeWindow: 20,
  /** Drift horizon N for R_N and BHAR_N. */
  horizon: 3,
  /** |z| at or above this is called unusual. */
  zUnusual: 2,
  /** Nearest events kept by `matchSimilar`. */
  neighbours: 5,
} as const;

export interface EventMetrics {
  eventId: string;
  baseDay: number;
  reactDay: number;
  baseClose: number;
  react: { o: number; c: number; v: number | null } | null;
  /** % values; null when a needed bar is missing. */
  r0: number | null;
  gap: number | null;
  intra: number | null;
  horizon: number;
  /** Session +N actually used (may be < horizon when the window has not finished). */
  horizonReached: number | null;
  rN: number | null;
  benchmark: { symbol: string; r0: number | null; rN: number | null } | null;
  ar0: number | null;
  bharN: number | null;
  sigma: number | null;
  /** Returns used for σ. */
  sigmaN: number;
  z: number | null;
  volumeRatio: number | null;
  /** Type-specific numbers, see `typeMetrics`. */
  extra: TypeMetrics | null;
}

export type TypeMetrics =
  | { type: 'earnings'; surprisePct: number | null; verdict: 'beat' | 'miss' | 'inline' | null }
  | { type: 'dividend'; amount: number; yieldPct: number; expectedGap: number; residualGap: number | null; changePct: number | null }
  | { type: 'split'; /** price multiplier to/from */ ratio: number; unadjustedGap: number; adjustedHistory: boolean | null }
  | { type: 'analyst'; /** 100·(T_new − T_old)/T_old */ targetChangePct: number | null; /** 100·(T_new − C_b)/C_b */ upsidePct: number | null }
  | { type: 'insider'; /** net open-market value: buys − sells, currency */ netValue: number };

export type MetricsResult = { ok: true; m: EventMetrics } | { ok: false; reason: string };

/**
 * Reaction metrics of one event. `daily` and `bench` are daily bars (date keys), ascending.
 * `all` = every event of the symbol (for type metrics that need the previous event).
 */
export function eventMetrics(
  ev: MarketEvent,
  daily: readonly Bar[],
  cal: SessionCalendar,
  opts: { bench?: { symbol: string; bars: readonly Bar[] } | null; all?: readonly MarketEvent[]; horizon?: number; volWindow?: number } = {},
): MetricsResult {
  const a = alignEvent(ev, cal);
  if (!a.ok) return { ok: false, reason: a.detail };
  const bi = indexOfTime(daily, a.base);
  if (bi < 0) return { ok: false, reason: 'No close for the base session in the loaded history.' };
  const base = daily[bi];
  const ri = indexOfTime(daily, a.react);
  const react = ri >= 0 ? daily[ri] : null;
  const H = opts.horizon ?? ENGINE_DEFAULTS.horizon;

  // drift to +N: the last available session up to N (never extrapolated)
  let horizonReached: number | null = null;
  let rN: number | null = null;
  let dayN: number | null = null;
  if (react) {
    for (let k = H; k >= 1; k--) {
      const d = cal.shiftTradingDays(a.react, k);
      const j = indexOfTime(daily, d);
      if (j >= 0) {
        horizonReached = k;
        rN = num(pctChange(daily[j].c, base.c));
        dayN = d;
        break;
      }
    }
  }
  const r0 = react ? num(pctChange(react.c, base.c)) : null;
  const gap = react ? num(pctChange(react.o, base.c)) : null;
  const intra = react ? num(pctChange(react.c, react.o)) : null;

  // benchmark over exactly the same sessions
  let benchmark: EventMetrics['benchmark'] = null;
  if (opts.bench) {
    const B = opts.bench.bars;
    const bb = indexOfTime(B, a.base);
    const br = indexOfTime(B, a.react);
    const bn = dayN !== null ? indexOfTime(B, dayN) : -1;
    benchmark = {
      symbol: opts.bench.symbol,
      r0: bb >= 0 && br >= 0 ? num(pctChange(B[br].c, B[bb].c)) : null,
      rN: bb >= 0 && bn >= 0 ? num(pctChange(B[bn].c, B[bb].c)) : null,
    };
  }
  const ar0 = r0 !== null && benchmark?.r0 != null ? r0 - benchmark.r0 : null;
  const bharN = rN !== null && benchmark?.rN != null ? rN - benchmark.rN : null;

  // volatility of normal days before the event (residual vs benchmark when available)
  const L = opts.volWindow ?? ENGINE_DEFAULTS.volWindow;
  const rets: number[] = [];
  for (let i = Math.max(1, bi - L + 1); i <= bi; i++) {
    const r = pctChange(daily[i].c, daily[i - 1].c);
    if (!Number.isFinite(r)) continue;
    if (opts.bench) {
      const B = opts.bench.bars;
      const j = indexOfTime(B, daily[i].t);
      const k = indexOfTime(B, daily[i - 1].t);
      if (j < 0 || k < 0) continue;
      rets.push(r - pctChange(B[j].c, B[k].c));
    } else rets.push(r);
  }
  const sigma = rets.length >= 20 ? stdev(rets) : null;
  const move = opts.bench ? ar0 : r0;
  const z = sigma && move !== null ? move / sigma : null;

  // volume vs median of the sessions before
  const vols: number[] = [];
  for (let i = Math.max(0, bi - ENGINE_DEFAULTS.volumeWindow + 1); i <= bi; i++) if (daily[i].v !== null && daily[i].v! > 0) vols.push(daily[i].v!);
  const medV = vols.length >= 10 ? median(vols) : null;
  const volumeRatio = react && react.v !== null && medV ? react.v / medV : null;

  const m: EventMetrics = {
    eventId: ev.id,
    baseDay: a.base,
    reactDay: a.react,
    baseClose: base.c,
    react: react ? { o: react.o, c: react.c, v: react.v } : null,
    r0,
    gap,
    intra,
    horizon: H,
    horizonReached,
    rN,
    benchmark,
    ar0,
    bharN,
    sigma,
    sigmaN: rets.length,
    z,
    volumeRatio,
    extra: typeMetrics(ev, base.c, gap, opts.all ?? []),
  };
  return { ok: true, m };
}

/** Numbers that only make sense for one event type. */
export function typeMetrics(ev: MarketEvent, baseClose: number, gap: number | null, all: readonly MarketEvent[]): TypeMetrics | null {
  const d = ev.details;
  if (ev.type === 'earnings') {
    const s = epsSurprise(ev.figures);
    return { type: 'earnings', surprisePct: s?.pct ?? null, verdict: s?.verdict ?? null };
  }
  if (d?.kind === 'dividend') {
    // the stock trades without the dividend from the ex-date: expected mechanical gap = −amount/C_b
    const yieldPct = (100 * d.amount) / baseClose;
    const prev = all
      .filter((e) => e.symbol === ev.symbol && e.type === 'dividend' && e.date < ev.date && e.details?.kind === 'dividend')
      .sort((x, y) => (x.date < y.date ? 1 : -1))[0];
    const prevAmount = prev?.details?.kind === 'dividend' ? prev.details.amount : null;
    return {
      type: 'dividend',
      amount: d.amount,
      yieldPct,
      expectedGap: -yieldPct,
      residualGap: gap === null ? null : gap + yieldPct,
      changePct: prevAmount ? num(pctChange(d.amount, prevAmount)) : null,
    };
  }
  if (d?.kind === 'split' && d.fromFactor > 0 && d.toFactor > 0) {
    // "4-for-1": from 4, to 1 → each share becomes 4, price × to/from = ×0.25. Unadjusted history
    // would gap by 100·(to/from − 1) = −75%; split-adjusted history shows no such jump.
    const ratio = d.toFactor / d.fromFactor;
    const unadjustedGap = 100 * (ratio - 1);
    const adjustedHistory = gap === null ? null : Math.abs(gap) < Math.abs(unadjustedGap) / 2;
    return { type: 'split', ratio, unadjustedGap, adjustedHistory };
  }
  if (d?.kind === 'analyst') {
    return {
      type: 'analyst',
      targetChangePct: d.targetFrom && d.targetTo ? num(pctChange(d.targetTo, d.targetFrom)) : null,
      upsidePct: d.targetTo ? num(pctChange(d.targetTo, baseClose)) : null,
    };
  }
  if (d?.kind === 'insider') return { type: 'insider', netValue: d.buyValue - d.sellValue };
  return null;
}

/** The numeric feature events are matched on, per type (null = this event cannot be matched). */
/** Machine-readable feature name; the SDK words it per locale (ADR-0016). */
export type MatchFeatureKind = 'eps-surprise' | 'dividend-change' | 'rating-direction' | 'insider-side';

export function matchFeature(ev: MarketEvent, all: readonly MarketEvent[]): { value: number; kind: MatchFeatureKind; label: string } | null {
  if (ev.type === 'earnings') {
    const s = epsSurprise(ev.figures);
    return s?.pct != null ? { value: s.pct, kind: 'eps-surprise', label: 'EPS surprise' } : null;
  }
  if (ev.type === 'dividend' && ev.details?.kind === 'dividend') {
    const t = typeMetrics(ev, 1, null, all);
    return t?.type === 'dividend' && t.changePct !== null ? { value: t.changePct, kind: 'dividend-change', label: 'dividend change' } : null;
  }
  if (ev.details?.kind === 'analyst') {
    const v = ev.details.direction === 'up' ? 1 : ev.details.direction === 'down' ? -1 : 0;
    return { value: v, kind: 'rating-direction', label: 'rating direction' };
  }
  if (ev.details?.kind === 'insider') {
    return { value: ev.details.side === 'buy' ? 1 : ev.details.side === 'sell' ? -1 : 0, kind: 'insider-side', label: 'insider buy/sell' };
  }
  return null;
}

export interface SimilarMatch {
  /** Feature of the target event. */
  feature: { value: number; kind: MatchFeatureKind; label: string };
  /** Chosen neighbours, nearest first: |Δfeature|, same sign of the feature required. */
  neighbours: { ev: MarketEvent; feature: number; distance: number; m: EventMetrics }[];
  /** Base rate over neighbours that have R₀. */
  n: number;
  up: number;
  medianR0: number | null;
  medianAR0: number | null;
  minR0: number | null;
  maxR0: number | null;
}

/**
 * Previous events of the same symbol and type closest to `target` by its match feature.
 * Rule: same sign of the feature (beat with beat, cut with cut), then smallest |Δfeature|.
 * Only events strictly before the target are used — no look-ahead.
 */
export function matchSimilar(
  target: MarketEvent,
  all: readonly MarketEvent[],
  metricsOf: (ev: MarketEvent) => MetricsResult,
  k: number = ENGINE_DEFAULTS.neighbours,
): SimilarMatch | null {
  const f = matchFeature(target, all);
  if (!f) return null;
  const sign = Math.sign(f.value);
  const cands: SimilarMatch['neighbours'] = [];
  for (const e of all) {
    if (e.id === target.id || e.symbol !== target.symbol || e.type !== target.type || e.date >= target.date) continue;
    const fe = matchFeature(e, all);
    if (!fe || Math.sign(fe.value) !== sign) continue;
    const r = metricsOf(e);
    if (!r.ok || r.m.r0 === null) continue;
    cands.push({ ev: e, feature: fe.value, distance: Math.abs(fe.value - f.value), m: r.m });
  }
  cands.sort((x, y) => x.distance - y.distance || (x.ev.date < y.ev.date ? 1 : -1));
  // one neighbour per reaction session: events sharing a session share one price move, and counting
  // it several times would inflate the base rate; the target's own session is excluded too
  const own = metricsOf(target);
  const seen = new Set<number>(own.ok ? [own.m.reactDay] : []);
  const neighbours: SimilarMatch['neighbours'] = [];
  for (const c of cands) {
    if (neighbours.length >= k) break;
    if (seen.has(c.m.reactDay)) continue;
    seen.add(c.m.reactDay);
    neighbours.push(c);
  }
  const r0s = neighbours.map((x) => x.m.r0!);
  const ars = neighbours.map((x) => x.m.ar0).filter((v): v is number => v !== null);
  return {
    feature: f,
    neighbours,
    n: r0s.length,
    up: r0s.filter((v) => v > 0).length,
    medianR0: r0s.length ? median(r0s) : null,
    medianAR0: ars.length ? median(ars) : null,
    minR0: r0s.length ? Math.min(...r0s) : null,
    maxR0: r0s.length ? Math.max(...r0s) : null,
  };
}

/** Longest gap between a fiscal quarter end and its earnings release that still counts as a match. */
export const STATEMENT_MATCH_DAYS = 100;

/**
 * Matches an earnings release to the fiscal quarter it reports: the latest quarter that ended
 * BEFORE the release and at most STATEMENT_MATCH_DAYS earlier (companies report 3–10 weeks after
 * the quarter end). No match → null (e.g. the plan returns only recent quarters).
 */
export function matchStatement(releaseDate: string, statements: readonly QuarterStatement[]): QuarterStatement | null {
  const R = dateKey(releaseDate);
  let best: QuarterStatement | null = null;
  for (const s of statements) {
    const F = dateKey(s.fiscalDate);
    const days = (R - F) / 86_400_000;
    if (days <= 0 || days > STATEMENT_MATCH_DAYS) continue;
    if (!best || s.fiscalDate > best.fiscalDate) best = s;
  }
  return best;
}

/** Year-over-year revenue growth, % = 100·(Rev − Rev_{−4q})/Rev_{−4q}; null without both quarters. */
export function revenueGrowth(s: QuarterStatement | null | undefined): number | null {
  if (!s || s.revenue === null || s.revenueYearAgo === null) return null;
  return num(pctChange(s.revenue, s.revenueYearAgo));
}

/** Sample standard deviation (n − 1). */
export function stdev(xs: readonly number[]): number {
  const n = xs.length;
  if (n < 2) return NaN;
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  return Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
}

export function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function num(v: number): number | null {
  return Number.isFinite(v) ? v : null;
}
