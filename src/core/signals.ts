/**
 * domain/signals — Signal Engine (ADR-0013): user rules evaluated over live price observations.
 *
 * Pure: no DOM, no timers, no clock, no I/O. The host passes `receivedAt` (its clock when the
 * observation arrived) with every observation. Replaying the same (observation, receivedAt) log
 * with the same rule versions yields the same occurrences and ids.
 *
 * Two clocks, each used for what it can honestly answer (measured 2026-12-13: Twelve Data stamps
 * BTC/USD stream prices with MINUTE resolution — ~1 price/s, all with the same `timestamp` within
 * a minute — so source time cannot place a price inside a 60-second window):
 *   receipt time  window axis: base, completeness (gaps), cooldown, occurrence id;
 *   source time   order and freshness: an observation older (by source time) than the latest one
 *                 is refused for the window; lag = receivedAt − sourceTime must not exceed
 *                 maxAgeSec + the observed source timestamp resolution; the bar a signal is drawn
 *                 on is the bar of its source time.
 *
 * A signal is a conclusion of a rule, not an external publication: nothing here creates or reads
 * a MarketEvent, and nothing here reads bars. The input is every valid PriceObservation,
 * independent of how the bar classifier filed it.
 *
 * Rule kind `price-move`, semantics v1 (ADR-0013 §4), for the latest observation received at R:
 *   base        last buffered observation received at ≤ R − N  ("as-of" the window start)
 *   complete    base exists, base.receivedAt ≥ R − N − G, every receipt gap base…R ≤ G
 *   fresh       R − sourceTime ≤ A + resolution  and  sourceTime − R ≤ A
 *   fires       up: Δ ≥ X · down: Δ ≤ −X · both: |Δ| ≥ X           (Δ = pctChange(P, base))
 *   re-arms     ≥ C seconds after firing AND a complete fresh window with the move calmed to ≤ X·F
 *   reconnect   discontinuity(): buffer cleared; observations with a source time older than the
 *               last pre-break one are refused; armed state is kept
 */
import type { PriceObservation } from './shared';
import { pctChange } from './research';

export const SIGNAL_SCHEMA = 1 as const;
/** Version of the `price-move` evaluation semantics (part of every occurrence). */
export const PRICE_MOVE_SEMANTICS = 1 as const;

const EPS = 1e-9;
const MS = 1000;
const MINUTE = 60_000;

// ------------------------------------------------------------------ rules

export type MoveDirection = 'up' | 'down' | 'both';

/** Rule as supplied by the host. Optional fields get documented defaults. */
export interface PriceMoveRule {
  kind: 'price-move';
  /** Stable rule id chosen by the host: [A-Za-z0-9._-], 1…64 chars. */
  id: string;
  /** Positive integer; bump it whenever parameters change. */
  version: number;
  symbol: string;
  enabled?: boolean;
  /** N — window length, seconds (5…3600). */
  windowSec: number;
  /** X — threshold, percent (> 0, ≤ 100). 1 = 1 %. */
  thresholdPct: number;
  direction?: MoveDirection;
  /** G — longest allowed silence between received observations inside the window, seconds. Default min(15, N). */
  maxGapSec?: number;
  /** A — allowed delivery lag beyond the source timestamp resolution, seconds. Default 10. */
  maxAgeSec?: number;
  /** C — minimum time between two firings, seconds. Default N. */
  cooldownSec?: number;
  /** F — the move must calm to ≤ X·F before the rule can fire again. Default 0.5. */
  rearmFraction?: number;
}

export type SignalRule = PriceMoveRule;

/** A rule with defaults filled in: exactly what was evaluated (stored in every occurrence). */
export interface ResolvedPriceMoveRule {
  kind: 'price-move';
  id: string;
  version: number;
  symbol: string;
  enabled: boolean;
  windowSec: number;
  thresholdPct: number;
  direction: MoveDirection;
  maxGapSec: number;
  maxAgeSec: number;
  cooldownSec: number;
  rearmFraction: number;
}

export type ResolvedSignalRule = ResolvedPriceMoveRule;

export type RuleRejection = 'invalid' | 'unknown-kind' | 'duplicate-id' | 'version-conflict' | 'stale-version';

export interface SetRulesResult {
  accepted: { id: string; version: number; symbol: string; reset: boolean }[];
  rejected: { index: number; id: string | null; reason: RuleRejection; detail: string }[];
}

const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export function resolveRule(raw: unknown): { ok: true; rule: ResolvedSignalRule } | { ok: false; reason: RuleRejection; detail: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'invalid', detail: 'rule must be an object' };
  const r = raw as Record<string, unknown>;
  if (r.kind !== 'price-move') return { ok: false, reason: 'unknown-kind', detail: `unsupported kind: ${String(r.kind)}` };
  const bad = (detail: string) => ({ ok: false as const, reason: 'invalid' as const, detail });
  if (typeof r.id !== 'string' || !ID_RE.test(r.id)) return bad('id: 1…64 chars of [A-Za-z0-9._-]');
  if (!Number.isInteger(r.version) || (r.version as number) < 1) return bad('version: positive integer');
  if (typeof r.symbol !== 'string' || !r.symbol.trim()) return bad('symbol: non-empty string');
  if (r.enabled !== undefined && typeof r.enabled !== 'boolean') return bad('enabled: boolean');
  const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
  if (!num(r.windowSec) || (r.windowSec as number) < 5 || (r.windowSec as number) > 3600) return bad('windowSec: 5…3600');
  const N = r.windowSec as number;
  if (!num(r.thresholdPct) || !((r.thresholdPct as number) > 0) || (r.thresholdPct as number) > 100) return bad('thresholdPct: (0, 100]');
  const direction = r.direction ?? 'both';
  if (direction !== 'up' && direction !== 'down' && direction !== 'both') return bad('direction: up | down | both');
  const maxGapSec = r.maxGapSec ?? Math.min(15, N);
  if (!num(maxGapSec) || !((maxGapSec as number) > 0) || (maxGapSec as number) > N) return bad('maxGapSec: (0, windowSec]');
  const maxAgeSec = r.maxAgeSec ?? 10;
  if (!num(maxAgeSec) || !((maxAgeSec as number) > 0) || (maxAgeSec as number) > 3600) return bad('maxAgeSec: (0, 3600]');
  const cooldownSec = r.cooldownSec ?? N;
  if (!num(cooldownSec) || (cooldownSec as number) < 0 || (cooldownSec as number) > 86400) return bad('cooldownSec: [0, 86400]');
  const rearmFraction = r.rearmFraction ?? 0.5;
  if (!num(rearmFraction) || (rearmFraction as number) < 0 || (rearmFraction as number) >= 1) return bad('rearmFraction: [0, 1)');
  return {
    ok: true,
    rule: {
      kind: 'price-move',
      id: r.id,
      version: r.version as number,
      symbol: r.symbol.trim(),
      enabled: (r.enabled as boolean | undefined) ?? true,
      windowSec: N,
      thresholdPct: r.thresholdPct as number,
      direction,
      maxGapSec: maxGapSec as number,
      maxAgeSec: maxAgeSec as number,
      cooldownSec: cooldownSec as number,
      rearmFraction: rearmFraction as number,
    },
  };
}

function fingerprint(r: ResolvedSignalRule): string {
  return [r.kind, r.symbol, r.enabled, r.windowSec, r.thresholdPct, r.direction, r.maxGapSec, r.maxAgeSec, r.cooldownSec, r.rearmFraction].join('|');
}

// ------------------------------------------------------------------ results

export type EvaluationStatus = 'fired' | 'below-threshold' | 'cooling' | 'insufficient-window' | 'stale';
export type EvaluationDetail = 'no-base' | 'base-too-old' | 'gap' | 'too-old' | 'clock-skew' | 'rearmed';

export interface SignalEvaluation {
  ruleId: string;
  ruleVersion: number;
  symbol: string;
  /** Host clock when the evaluated (latest) observation was received. */
  receivedAt: number;
  /** Source time of that observation. */
  sourceTime: number;
  status: EvaluationStatus;
  detail?: EvaluationDetail;
  changePct: number | null;
  /** receivedAt of the base observation. */
  baseReceivedAt: number | null;
}

export interface SignalPoint {
  receivedAt: number;
  sourceTime: number;
  price: number;
}

export interface SignalOccurrence {
  schema: typeof SIGNAL_SCHEMA;
  /** Deterministic: `<ruleId>@v<version>/<symbol>/<receivedAt>`. */
  id: string;
  rule: { id: string; version: number; kind: 'price-move'; semantics: typeof PRICE_MOVE_SEMANTICS; params: Omit<ResolvedPriceMoveRule, 'kind' | 'id' | 'version' | 'symbol' | 'enabled'> };
  symbol: string;
  /** Host clock when the observation that completed the move was received (= detection time). */
  detectedAt: number;
  base: SignalPoint;
  current: SignalPoint;
  /** Percent (5 = +5 %), from domain/research pctChange. */
  changePct: number;
  direction: 'up' | 'down';
  window: {
    seconds: number;
    /** receivedAt of base and current. */
    from: number;
    to: number;
    observations: number;
    maxGapMs: number;
    /** Source timestamp resolution observed for this symbol (60000 = minute stamps). */
    sourceResolutionMs: number;
  };
}

export type IngestStatus = 'accepted' | 'out-of-order' | 'invalid' | 'untracked' | 'before-discontinuity';

export interface IngestResult {
  status: IngestStatus;
  evaluations: SignalEvaluation[];
  occurrences: SignalOccurrence[];
}

// ------------------------------------------------------------------ bounded buffer

/** Append-only ring of (receivedAt, sourceTime, price) with fixed capacity. */
export class ObservationRing {
  private readonly r: Float64Array;
  private readonly s: Float64Array;
  private readonly p: Float64Array;
  private head = 0;
  private len = 0;
  /** Observations dropped because the ring was full (oldest first). */
  evicted = 0;

  constructor(readonly capacity: number) {
    this.r = new Float64Array(capacity);
    this.s = new Float64Array(capacity);
    this.p = new Float64Array(capacity);
  }

  get size(): number {
    return this.len;
  }
  private k(i: number): number {
    return (this.head + i) % this.capacity;
  }
  receivedAt(i: number): number {
    return this.r[this.k(i)];
  }
  sourceTime(i: number): number {
    return this.s[this.k(i)];
  }
  price(i: number): number {
    return this.p[this.k(i)];
  }
  point(i: number): SignalPoint {
    return { receivedAt: this.receivedAt(i), sourceTime: this.sourceTime(i), price: this.price(i) };
  }
  /** Last index with receivedAt ≤ `t`, or −1. */
  lastAtOrBefore(t: number): number {
    let lo = 0;
    let hi = this.len;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.receivedAt(mid) <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }
  /** Caller guarantees receivedAt is not before the last one. */
  push(receivedAt: number, sourceTime: number, price: number): void {
    if (this.len === this.capacity) {
      this.head = (this.head + 1) % this.capacity;
      this.len--;
      this.evicted++;
    }
    const k = this.k(this.len);
    this.r[k] = receivedAt;
    this.s[k] = sourceTime;
    this.p[k] = price;
    this.len++;
  }
  /** Drop observations received strictly before `t` (not counted as evictions). */
  trimBefore(t: number): void {
    let m = 0;
    while (m < this.len && this.receivedAt(m) < t) m++;
    this.head = (this.head + m) % this.capacity;
    this.len -= m;
  }
  clear(): void {
    this.head = 0;
    this.len = 0;
  }
}

// ------------------------------------------------------------------ engine

interface RuleState {
  rule: ResolvedSignalRule;
  armed: boolean;
  lastFiredAt: number | null;
  lastEvaluation: SignalEvaluation | null;
  fired: number;
}

interface SymbolBuffer {
  ring: ObservationRing;
  /** Latest accepted source time (order guard); survives a discontinuity. */
  lastSource: number;
  /** Observations with a source time below this are refused (set by a discontinuity). */
  since: number;
  /** True while every source time seen is a whole minute (Twelve Data stream stamps). */
  minuteStamped: boolean;
  seen: number;
  discontinuities: number;
}

export interface SignalRuleState {
  rule: ResolvedSignalRule;
  armed: boolean;
  lastFiredAt: number | null;
  fired: number;
  lastEvaluation: SignalEvaluation | null;
}

export interface SignalBufferState {
  symbol: string;
  size: number;
  capacity: number;
  /** receivedAt of the oldest / newest buffered observation. */
  from: number | null;
  to: number | null;
  /** Observed source timestamp resolution: 60000 while all stamps are whole minutes, else 1000; null before any. */
  sourceResolutionMs: number | null;
  evicted: number;
  discontinuities: number;
}

export interface SignalEngineState {
  schema: typeof SIGNAL_SCHEMA;
  rules: SignalRuleState[];
  buffers: SignalBufferState[];
  occurrences: SignalOccurrence[];
  counters: Record<IngestStatus, number>;
}

export interface SignalEngineOptions {
  /** Observations kept per symbol (default 4096). */
  capacity?: number;
  /** Occurrences kept in history (default 500). */
  historyLimit?: number;
}

export class SignalEngine {
  private readonly capacity: number;
  private readonly historyLimit: number;
  private readonly ruleStates = new Map<string, RuleState>();
  /** Highest version and its fingerprint ever accepted per rule id (survives removal). */
  private readonly seen = new Map<string, { version: number; fp: string }>();
  private readonly buffers = new Map<string, SymbolBuffer>();
  private history: SignalOccurrence[] = [];
  private readonly counters: Record<IngestStatus, number> = { accepted: 0, 'out-of-order': 0, invalid: 0, untracked: 0, 'before-discontinuity': 0 };

  constructor(opts: SignalEngineOptions = {}) {
    this.capacity = Math.max(16, Math.floor(opts.capacity ?? 4096));
    this.historyLimit = Math.max(1, Math.floor(opts.historyLimit ?? 500));
  }

  /** Replace the whole rule set. Never throws for bad input: refusals are listed in the result. */
  setRules(input: readonly unknown[]): SetRulesResult {
    const res: SetRulesResult = { accepted: [], rejected: [] };
    const next = new Map<string, RuleState>();
    const pendingSeen = new Map<string, { version: number; fp: string }>();
    (Array.isArray(input) ? input : []).forEach((raw, index) => {
      const r = resolveRule(raw);
      const rawId = raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string' ? (raw as { id: string }).id : null;
      if (!r.ok) return void res.rejected.push({ index, id: rawId, reason: r.reason, detail: r.detail });
      const rule = r.rule;
      if (next.has(rule.id)) return void res.rejected.push({ index, id: rule.id, reason: 'duplicate-id', detail: 'id already used earlier in this call' });
      const fp = fingerprint(rule);
      const prev = this.seen.get(rule.id);
      if (prev && rule.version < prev.version) return void res.rejected.push({ index, id: rule.id, reason: 'stale-version', detail: `version ${rule.version} < known ${prev.version}` });
      if (prev && rule.version === prev.version && prev.fp !== fp) {
        return void res.rejected.push({ index, id: rule.id, reason: 'version-conflict', detail: `parameters of ${rule.id}@v${rule.version} differ from the accepted ones; bump version` });
      }
      const cur = this.ruleStates.get(rule.id);
      const keep = cur && cur.rule.version === rule.version;
      next.set(rule.id, keep ? cur : { rule, armed: true, lastFiredAt: null, lastEvaluation: null, fired: 0 });
      pendingSeen.set(rule.id, { version: rule.version, fp });
      res.accepted.push({ id: rule.id, version: rule.version, symbol: rule.symbol, reset: !keep });
    });
    for (const [id, s] of pendingSeen) this.seen.set(id, s);
    this.ruleStates.clear();
    for (const [id, s] of next) this.ruleStates.set(id, s);
    // buffers only for watched symbols; a newly watched symbol starts empty (no retroactive data)
    const watched = new Set([...this.ruleStates.values()].map((s) => s.rule.symbol));
    for (const sym of [...this.buffers.keys()]) if (!watched.has(sym)) this.buffers.delete(sym);
    for (const sym of watched) {
      if (!this.buffers.has(sym)) {
        this.buffers.set(sym, { ring: new ObservationRing(this.capacity), lastSource: -Infinity, since: -Infinity, minuteStamped: true, seen: 0, discontinuities: 0 });
      }
    }
    return res;
  }

  rules(): ResolvedSignalRule[] {
    return [...this.ruleStates.values()].map((s) => ({ ...s.rule }));
  }

  watchedSymbols(): string[] {
    return [...this.buffers.keys()];
  }

  /** Feed one observation. `receivedAt` is the host clock (ms) when it arrived. */
  ingest(obs: PriceObservation, receivedAt: number): IngestResult {
    const out: IngestResult = { status: 'invalid', evaluations: [], occurrences: [] };
    if (!obs || typeof obs.symbol !== 'string' || !Number.isFinite(obs.price) || !(obs.price > 0) || !Number.isFinite(obs.time) || !Number.isFinite(receivedAt)) {
      this.counters.invalid++;
      return out;
    }
    const buf = this.buffers.get(obs.symbol);
    if (!buf) {
      out.status = 'untracked';
      this.counters.untracked++;
      return out;
    }
    if (obs.time < buf.since) {
      out.status = 'before-discontinuity';
      this.counters['before-discontinuity']++;
      return out;
    }
    // a price stamped earlier than one we already hold is a late delivery: it says nothing about
    // the price NOW, so it never enters the receipt-time window (no retroactive signals)
    if (obs.time < buf.lastSource) {
      out.status = 'out-of-order';
      this.counters['out-of-order']++;
      return out;
    }
    const ring = buf.ring;
    const R = Math.max(receivedAt, ring.size ? ring.receivedAt(ring.size - 1) : -Infinity); // keep the axis monotonic
    ring.push(R, obs.time, obs.price);
    buf.lastSource = obs.time;
    buf.seen++;
    if (obs.time % MINUTE !== 0) buf.minuteStamped = false;
    out.status = 'accepted';
    this.counters.accepted++;
    const resolution = buf.minuteStamped ? MINUTE : MS;
    for (const st of this.ruleStates.values()) {
      if (st.rule.symbol !== obs.symbol || !st.rule.enabled) continue;
      const ev = this.evaluate(st, ring, resolution);
      st.lastEvaluation = ev.evaluation;
      out.evaluations.push(ev.evaluation);
      if (ev.occurrence) {
        out.occurrences.push(ev.occurrence);
        this.history.push(ev.occurrence);
        if (this.history.length > this.historyLimit) this.history.splice(0, this.history.length - this.historyLimit);
      }
    }
    // keep only what any rule on this symbol can still use as a base
    let horizon = 0;
    for (const st of this.ruleStates.values()) if (st.rule.symbol === obs.symbol) horizon = Math.max(horizon, (st.rule.windowSec + st.rule.maxGapSec) * MS);
    if (horizon > 0) ring.trimBefore(R - horizon);
    return out;
  }

  /**
   * Transport break (reconnect) for one symbol, or for all when `symbol` is null. The buffer is
   * cleared and observations stamped before the last pre-break one are refused.
   */
  discontinuity(symbol: string | null): void {
    for (const [sym, buf] of this.buffers) {
      if (symbol !== null && sym !== symbol) continue;
      buf.since = Math.max(buf.since, buf.lastSource);
      buf.ring.clear();
      buf.discontinuities++;
    }
  }

  occurrences(): SignalOccurrence[] {
    return this.history.slice();
  }

  state(): SignalEngineState {
    return {
      schema: SIGNAL_SCHEMA,
      rules: [...this.ruleStates.values()].map((s) => ({
        rule: { ...s.rule },
        armed: s.armed,
        lastFiredAt: s.lastFiredAt,
        fired: s.fired,
        lastEvaluation: s.lastEvaluation ? { ...s.lastEvaluation } : null,
      })),
      buffers: [...this.buffers].map(([symbol, b]) => ({
        symbol,
        size: b.ring.size,
        capacity: b.ring.capacity,
        from: b.ring.size ? b.ring.receivedAt(0) : null,
        to: b.ring.size ? b.ring.receivedAt(b.ring.size - 1) : null,
        sourceResolutionMs: b.seen ? (b.minuteStamped ? MINUTE : MS) : null,
        evicted: b.ring.evicted,
        discontinuities: b.discontinuities,
      })),
      occurrences: this.occurrences(),
      counters: { ...this.counters },
    };
  }

  /** Drop rules, buffers and history (instance destroy). Version memory is kept. */
  clear(): void {
    this.ruleStates.clear();
    this.buffers.clear();
    this.history = [];
  }

  private evaluate(st: RuleState, ring: ObservationRing, resolution: number): { evaluation: SignalEvaluation; occurrence?: SignalOccurrence } {
    const r = st.rule;
    const last = ring.size - 1;
    const R = ring.receivedAt(last);
    const S = ring.sourceTime(last);
    const P = ring.price(last);
    const ev: SignalEvaluation = { ruleId: r.id, ruleVersion: r.version, symbol: r.symbol, receivedAt: R, sourceTime: S, status: 'insufficient-window', changePct: null, baseReceivedAt: null };
    const N = r.windowSec * MS;
    const G = r.maxGapSec * MS;
    // --- completeness (receipt time)
    const bi = ring.lastAtOrBefore(R - N);
    if (bi < 0) return { evaluation: { ...ev, detail: 'no-base' } };
    const baseR = ring.receivedAt(bi);
    ev.baseReceivedAt = baseR;
    if (R - N - baseR > G) return { evaluation: { ...ev, detail: 'base-too-old' } };
    let maxGap = 0;
    for (let i = bi + 1; i <= last; i++) maxGap = Math.max(maxGap, ring.receivedAt(i) - ring.receivedAt(i - 1));
    if (maxGap > G) return { evaluation: { ...ev, detail: 'gap' } };
    const change = pctChange(P, ring.price(bi));
    if (!Number.isFinite(change)) return { evaluation: { ...ev, detail: 'no-base' } };
    ev.changePct = change;
    // --- freshness (source time vs receipt)
    const lag = R - S;
    if (lag > r.maxAgeSec * MS + resolution) return { evaluation: { ...ev, status: 'stale', detail: 'too-old' } };
    if (-lag > r.maxAgeSec * MS) return { evaluation: { ...ev, status: 'stale', detail: 'clock-skew' } };
    // --- re-arming
    const X = r.thresholdPct;
    if (!st.armed) {
      const cooled = st.lastFiredAt === null || R - st.lastFiredAt >= r.cooldownSec * MS;
      const calm = X * r.rearmFraction + EPS;
      const calmNow = r.direction === 'up' ? change <= calm : r.direction === 'down' ? change >= -calm : Math.abs(change) <= calm;
      if (!(cooled && calmNow)) return { evaluation: { ...ev, status: 'cooling' } };
      st.armed = true;
      return { evaluation: { ...ev, status: 'below-threshold', detail: 'rearmed' } };
    }
    const up = change >= X - EPS;
    const down = change <= -X + EPS;
    const fires = r.direction === 'up' ? up : r.direction === 'down' ? down : up || down;
    if (!fires) return { evaluation: { ...ev, status: 'below-threshold' } };
    st.armed = false;
    st.lastFiredAt = R;
    st.fired++;
    const occurrence: SignalOccurrence = {
      schema: SIGNAL_SCHEMA,
      id: `${r.id}@v${r.version}/${r.symbol}/${R}`,
      rule: {
        id: r.id,
        version: r.version,
        kind: r.kind,
        semantics: PRICE_MOVE_SEMANTICS,
        params: { windowSec: r.windowSec, thresholdPct: r.thresholdPct, direction: r.direction, maxGapSec: r.maxGapSec, maxAgeSec: r.maxAgeSec, cooldownSec: r.cooldownSec, rearmFraction: r.rearmFraction },
      },
      symbol: r.symbol,
      detectedAt: R,
      base: ring.point(bi),
      current: { receivedAt: R, sourceTime: S, price: P },
      changePct: change,
      direction: change >= 0 ? 'up' : 'down',
      window: { seconds: r.windowSec, from: baseR, to: R, observations: last - bi + 1, maxGapMs: maxGap, sourceResolutionMs: resolution },
    };
    return { evaluation: { ...ev, status: 'fired' }, occurrence };
  }
}
