/**
 * Signal Engine (ADR-0013). Synthetic observations exist only here (ADR-0011): the product never
 * generates them. Each failure criterion of ADR-0013 has a test below.
 *
 * `feed` simulates a source with second-resolution stamps received `lag` ms later; the
 * "minute-stamped source" block reproduces the shape measured on the Twelve Data stream
 * (whole-minute `timestamp`, ~1 price per second).
 */
import { describe, expect, it } from 'vitest';
import { ObservationRing, SignalEngine, resolveRule, type PriceMoveRule, type SignalOccurrence } from '../src/core/signals';
import { SessionCalendar, SeriesStore, classifyObservation, type CalendarSpec } from '../src/core/market-data';
import { ianaZone } from '../src/platform/zone';

const B0 = 1796653800000; // 2026-12-07T14:30:00Z (a whole minute)
const s = (sec: number) => B0 + sec * 1000;
const SYM = 'BTC/USD';

const rule = (over: Partial<PriceMoveRule> = {}): PriceMoveRule => ({ kind: 'price-move', id: 'move', version: 1, symbol: SYM, windowSec: 60, thresholdPct: 1, ...over });

/** Feed (sec, price): source time = sec, received `lag` ms later. Collect occurrences. */
function feed(e: SignalEngine, pts: [number, number][], lag = 0): SignalOccurrence[] {
  const out: SignalOccurrence[] = [];
  for (const [sec, price] of pts) out.push(...e.ingest({ symbol: SYM, price, time: s(sec) }, s(sec) + lag).occurrences);
  return out;
}
const flat = (from: number, to: number, step: number, price: number): [number, number][] => {
  const r: [number, number][] = [];
  for (let t = from; t <= to; t += step) r.push([t, price]);
  return r;
};
const last = (e: SignalEngine) => e.state().rules[0].lastEvaluation!;

describe('rules: validation and versioning', () => {
  it('fills documented defaults', () => {
    const r = resolveRule(rule());
    expect(r).toEqual({ ok: true, rule: { kind: 'price-move', id: 'move', version: 1, symbol: SYM, enabled: true, windowSec: 60, thresholdPct: 1, direction: 'both', maxGapSec: 15, maxAgeSec: 10, cooldownSec: 60, rearmFraction: 0.5 } });
    expect(resolveRule(rule({ windowSec: 10 }))).toMatchObject({ ok: true, rule: { maxGapSec: 10, cooldownSec: 10 } });
  });

  it('refuses invalid input with a structured reason, never throws', () => {
    const e = new SignalEngine();
    const res = e.setRules([null, { kind: 'volume' }, rule({ windowSec: 1 }), rule({ thresholdPct: 0 }), rule({ id: 'bad id' }), rule({ maxGapSec: 120 }), rule({ version: 0 })]);
    expect(res.accepted).toEqual([]);
    expect(res.rejected.map((r) => r.reason)).toEqual(['invalid', 'unknown-kind', 'invalid', 'invalid', 'invalid', 'invalid', 'invalid']);
    expect(e.setRules('nope' as unknown as unknown[])).toEqual({ accepted: [], rejected: [] });
  });

  it('id@version is immutable: conflict, stale version, duplicate id; a higher version resets state', () => {
    const e = new SignalEngine();
    expect(e.setRules([rule()]).accepted).toEqual([{ id: 'move', version: 1, symbol: SYM, reset: true }]);
    feed(e, [...flat(0, 55, 5, 100), [60, 101]]);
    expect(e.state().rules[0].fired).toBe(1);
    // identical re-submission keeps the state (idempotent)
    expect(e.setRules([rule()]).accepted[0].reset).toBe(false);
    expect(e.state().rules[0].fired).toBe(1);
    // same version, other parameters → refused
    expect(e.setRules([rule({ thresholdPct: 2 })]).rejected[0]).toMatchObject({ id: 'move', reason: 'version-conflict' });
    // bump → accepted and reset; a second copy in the same call is a duplicate id
    const v2 = e.setRules([rule({ version: 2, thresholdPct: 2 }), rule({ version: 2, thresholdPct: 2 })]);
    expect(v2.accepted).toEqual([{ id: 'move', version: 2, symbol: SYM, reset: true }]);
    expect(v2.rejected[0].reason).toBe('duplicate-id');
    expect(e.state().rules[0]).toMatchObject({ fired: 0, armed: true });
    // going back to v1 is refused even after the rule was removed
    e.setRules([]);
    expect(e.setRules([rule()]).rejected[0].reason).toBe('stale-version');
  });
});

describe('price-move: base, completeness, freshness', () => {
  it('warms up: no base until N seconds of observations', () => {
    const e = new SignalEngine();
    e.setRules([rule()]);
    expect(feed(e, flat(0, 55, 5, 100))).toEqual([]);
    expect(last(e)).toMatchObject({ status: 'insufficient-window', detail: 'no-base' });
  });

  it('base = last observation received at or before R − N (as-of), never one inside the window', () => {
    const e = new SignalEngine();
    e.setRules([rule()]);
    const occ = feed(e, [[0, 100], [3, 100.5], ...flat(10, 55, 5, 100.5), [62, 101.01]]);
    // R − N = 2 s → base is the observation received at 0 (100), not the one at 3
    expect(occ).toHaveLength(1);
    expect(occ[0].base).toEqual({ receivedAt: s(0), sourceTime: s(0), price: 100 });
    expect(occ[0].current).toEqual({ receivedAt: s(62), sourceTime: s(62), price: 101.01 });
    expect(occ[0].changePct).toBeCloseTo(1.01, 10);
    expect(occ[0]).toMatchObject({
      schema: 1,
      id: `move@v1/${SYM}/${s(62)}`,
      direction: 'up',
      symbol: SYM,
      detectedAt: s(62),
      rule: { id: 'move', version: 1, kind: 'price-move', semantics: 1, params: { windowSec: 60, thresholdPct: 1, direction: 'both', maxGapSec: 15 } },
      window: { seconds: 60, from: s(0), to: s(62), observations: 13, maxGapMs: 7000, sourceResolutionMs: 1000 },
    });
  });

  it('exactly X % fires (float tolerance), just below does not', () => {
    const below = new SignalEngine();
    below.setRules([rule()]);
    expect(feed(below, [...flat(0, 55, 5, 100), [60, 100.99]])).toEqual([]);
    expect(last(below)).toMatchObject({ status: 'below-threshold' });
    const exact = new SignalEngine();
    exact.setRules([rule()]);
    expect(feed(exact, [...flat(0, 55, 5, 100), [60, 101]])).toHaveLength(1);
  });

  it('base older than R − N − G → insufficient (base-too-old)', () => {
    const e = new SignalEngine();
    e.setRules([rule()]);
    expect(feed(e, [[0, 100], ...flat(20, 70, 10, 100), [78, 105]])).toEqual([]);
    expect(last(e)).toMatchObject({ status: 'insufficient-window', detail: 'base-too-old', baseReceivedAt: s(0) });
  });

  it('silence longer than G inside the window → insufficient (gap), even for a big move', () => {
    const e = new SignalEngine();
    e.setRules([rule()]);
    expect(feed(e, [...flat(0, 30, 5, 100), [50, 100], [60, 110]])).toEqual([]);
    expect(last(e)).toMatchObject({ status: 'insufficient-window', detail: 'gap' });
  });

  it('delivery lag beyond A + source resolution → stale; never fires, still usable as a later base', () => {
    const e = new SignalEngine();
    e.setRules([rule()]);
    feed(e, flat(0, 55, 5, 100));
    // stamped 56 s, received 68 s: lag 12 s > 10 s + 1 s resolution
    expect(e.ingest({ symbol: SYM, price: 102, time: s(56) }, s(68)).occurrences).toEqual([]);
    expect(last(e)).toMatchObject({ status: 'stale', detail: 'too-old', changePct: 2 });
    // a fresh observation right after does fire
    expect(e.ingest({ symbol: SYM, price: 102, time: s(70) }, s(70)).occurrences).toHaveLength(1);
  });

  it('source time ahead of receipt beyond A → stale (clock-skew)', () => {
    const e = new SignalEngine();
    e.setRules([rule()]);
    feed(e, flat(0, 55, 5, 100));
    expect(e.ingest({ symbol: SYM, price: 102, time: s(80) }, s(60)).occurrences).toEqual([]);
    expect(last(e)).toMatchObject({ status: 'stale', detail: 'clock-skew' });
  });

  it('direction up/down', () => {
    const up = new SignalEngine();
    up.setRules([rule({ direction: 'up' })]);
    expect(feed(up, [...flat(0, 55, 5, 100), [60, 98]])).toEqual([]);
    const down = new SignalEngine();
    down.setRules([rule({ direction: 'down' })]);
    const occ = feed(down, [...flat(0, 55, 5, 100), [60, 98]]);
    expect(occ).toHaveLength(1);
    expect(occ[0]).toMatchObject({ direction: 'down', changePct: -2 });
  });
});

describe('price-move: re-firing', () => {
  it('one continuing move → one occurrence; re-arms after cooldown AND calm; then fires again', () => {
    const e = new SignalEngine();
    e.setRules([rule()]);
    const a = feed(e, [...flat(0, 55, 5, 100), [60, 101.5], [65, 102], [70, 102.5], [75, 103]]);
    expect(a).toHaveLength(1);
    expect(last(e)).toMatchObject({ status: 'cooling' });
    const b = feed(e, flat(80, 140, 5, 103));
    expect(b).toEqual([]);
    expect(e.state().rules[0].armed).toBe(true);
    const c = feed(e, [[145, 104.2]]);
    expect(c).toHaveLength(1);
    expect(c[0].base.price).toBe(103);
    expect(e.state().rules[0].fired).toBe(2);
  });

  it('calm alone is not enough before the cooldown', () => {
    const e = new SignalEngine();
    e.setRules([rule({ windowSec: 10, maxGapSec: 5, cooldownSec: 120 })]);
    feed(e, [...flat(0, 10, 2, 100), [12, 101]]); // fires at 12
    feed(e, flat(14, 60, 2, 101));
    expect(e.state().rules[0].armed).toBe(false);
    feed(e, flat(62, 132, 2, 101));
    expect(e.state().rules[0].armed).toBe(true);
  });
});

describe('ingestion: ordering, reconnect, bounds, determinism', () => {
  it('a price stamped earlier than one already held is refused for the window (no retroactive signal)', () => {
    const e = new SignalEngine();
    e.setRules([rule()]);
    feed(e, flat(0, 55, 5, 100));
    const late = e.ingest({ symbol: SYM, price: 200, time: s(52) }, s(56));
    expect(late).toEqual({ status: 'out-of-order', evaluations: [], occurrences: [] });
    expect(e.state().buffers[0].size).toBe(12);
    expect(feed(e, [[60, 100.2]])).toEqual([]);
  });

  it('reconnect: buffer cleared, pre-break stamps refused, fresh N seconds needed, armed state kept', () => {
    const e = new SignalEngine();
    e.setRules([rule()]);
    feed(e, [...flat(0, 55, 5, 100), [60, 101.2]]); // fired, cooling
    e.discontinuity(null);
    expect(e.state().buffers[0]).toMatchObject({ size: 0, discontinuities: 1 });
    // a replay stamped before the last pre-break observation
    expect(e.ingest({ symbol: SYM, price: 100, time: s(55) }, s(90)).status).toBe('before-discontinuity');
    feed(e, flat(90, 145, 5, 101.2));
    expect(last(e)).toMatchObject({ status: 'insufficient-window', detail: 'no-base' });
    // the same move continues after the break: still one occurrence
    feed(e, [[150, 101.2]]);
    expect(e.state().rules[0].fired).toBe(1);
  });

  it('a window spanning a reconnect never fires, even if the price jumped across the break', () => {
    const e = new SignalEngine();
    e.setRules([rule()]);
    feed(e, flat(0, 30, 5, 100));
    e.discontinuity(SYM);
    expect(feed(e, [[40, 105], [45, 105], [50, 105], [62, 105]])).toEqual([]);
  });

  it('untracked symbols are not buffered; buffers are bounded by capacity and horizon', () => {
    const e = new SignalEngine({ capacity: 16 });
    e.setRules([rule({ windowSec: 10, maxGapSec: 5 })]);
    expect(e.ingest({ symbol: 'ETH/USD', price: 1, time: s(0) }, s(0)).status).toBe('untracked');
    expect(e.state().buffers.map((b) => b.symbol)).toEqual([SYM]);
    feed(e, flat(0, 300, 1, 100)); // horizon N + G = 15 s
    const b = e.state().buffers[0];
    expect(b.size).toBeLessThanOrEqual(16);
    expect(b.from).toBeGreaterThanOrEqual(s(300 - 15));
    // a window longer than the capacity: overflow evicts, the window reports incomplete instead of a wrong base
    const small = new SignalEngine({ capacity: 16 });
    small.setRules([rule({ windowSec: 60, maxGapSec: 5 })]);
    feed(small, flat(0, 60, 1, 100));
    expect(small.state().buffers[0].evicted).toBeGreaterThan(0);
    expect(last(small)).toMatchObject({ status: 'insufficient-window', detail: 'no-base' });
  });

  it('ring: append, evict oldest, trim by time', () => {
    const r = new ObservationRing(4);
    for (let i = 1; i <= 6; i++) r.push(i, i, i * 10);
    expect(Array.from({ length: r.size }, (_, i) => r.receivedAt(i))).toEqual([3, 4, 5, 6]);
    expect(r.evicted).toBe(2);
    r.trimBefore(5);
    expect(r.point(0)).toEqual({ receivedAt: 5, sourceTime: 5, price: 50 });
    expect(r.lastAtOrBefore(5.5)).toBe(0);
  });

  it('deterministic: the same (observation, receivedAt) log and rule version give the same occurrences', () => {
    const pts: [number, number][] = [...flat(0, 55, 5, 100), [60, 101.5], ...flat(65, 140, 5, 101.5), [145, 99.9]];
    const run = () => {
      const e = new SignalEngine();
      e.setRules([rule()]);
      return feed(e, pts, 300);
    };
    expect(run()).toEqual(run());
    expect(run().map((o) => o.id)).toEqual([`move@v1/${SYM}/${s(60) + 300}`, `move@v1/${SYM}/${s(145) + 300}`]);
  });
});

describe('minute-stamped source (shape measured on the Twelve Data stream)', () => {
  /** One price per second; source time = the whole minute it falls in. */
  const tdFeed = (e: SignalEngine, from: number, to: number, priceAt: (sec: number) => number, extraLag = 0) => {
    const out: SignalOccurrence[] = [];
    for (let sec = from; sec <= to; sec++) {
      const stamp = B0 + Math.floor(sec / 60) * 60_000;
      out.push(...e.ingest({ symbol: SYM, price: priceAt(sec), time: stamp }, s(sec) + extraLag).occurrences);
    }
    return out;
  };

  it('windows run on receipt time: a 1 % move within 60 s fires although every stamp in a minute is equal', () => {
    const e = new SignalEngine();
    e.setRules([rule()]);
    const occ = tdFeed(e, 0, 150, (sec) => (sec < 100 ? 100 : 101.2));
    expect(occ).toHaveLength(1);
    expect(occ[0].current).toEqual({ receivedAt: s(100), sourceTime: s(60), price: 101.2 });
    expect(occ[0].base).toEqual({ receivedAt: s(40), sourceTime: s(0), price: 100 });
    expect(occ[0].window.sourceResolutionMs).toBe(60_000);
    expect(e.state().buffers[0].sourceResolutionMs).toBe(60_000);
  });

  it('freshness tolerates the stamp resolution (lag up to 60 s + A), not more', () => {
    const e = new SignalEngine();
    e.setRules([rule()]);
    tdFeed(e, 0, 119, () => 100); // last receipt at 119 s with stamp 60 s → lag 59 s: fresh
    expect(last(e).status).toBe('below-threshold');
    const stale = new SignalEngine();
    stale.setRules([rule()]);
    tdFeed(stale, 0, 119, () => 100, 12_000); // every price 12 s late on top of the stamp → lag up to 71 s
    expect(last(stale)).toMatchObject({ status: 'stale', detail: 'too-old' });
  });
});

describe('observations inside a minute bar: nothing correct is lost', () => {
  const spec = { id: 'UTC-24x7', timezone: 'UTC', open: '00:00', close: '24:00', weekend: [], holidays: [], validFrom: '1970-01-01', validTo: '2100-12-31' } as unknown as CalendarSpec;
  const cal = new SessionCalendar(spec, ianaZone('UTC'));

  it('second-stamped: bar OHLC reflects every distinct observation, late ones only extend high/low', () => {
    const st = new SeriesStore(SYM, '1min');
    const arrivals: [number, number][] = [[1, 100], [5, 101], [5, 101], [3, 99], [5, 102], [59, 100.5]];
    const outcomes = arrivals.map(([sec, price]) => st.applyObservation({ symbol: SYM, price, time: s(sec) }, cal).kind);
    expect(outcomes).toEqual(['new-bar', 'updated', 'duplicate', 'late-extended', 'updated', 'updated']);
    expect(st.bars).toEqual([{ t: B0, o: 100, h: 102, l: 99, c: 100.5, v: null, provisional: true }]);
  });

  it('minute-stamped (Twelve Data): a price that comes back within the stamp moves the close (regression)', () => {
    const st = new SeriesStore(SYM, '1min');
    // measured pattern: …36.73 → 36.72 → 36.73, all stamped with the same minute
    const prices = [47836.73, 47836.72, 47836.73, 47836.73];
    const kinds = prices.map((price) => st.applyObservation({ symbol: SYM, price, time: B0 }, cal).kind);
    // the 3rd is a new observation (price returned), the 4th an exact repeat of the close
    expect(kinds).toEqual(['new-bar', 'updated', 'updated', 'duplicate']);
    expect(st.bars[0]).toMatchObject({ o: 47836.73, h: 47836.73, l: 47836.72, c: 47836.73 });
    // first-arrival-wins keeps the old rule: a same-stamp observation never moves the close
    const fw = new SeriesStore(SYM, '1min', { sameTimestamp: 'first-arrival-wins' });
    fw.applyObservation({ symbol: SYM, price: 1, time: B0 }, cal);
    fw.applyObservation({ symbol: SYM, price: 2, time: B0 }, cal);
    expect(classifyObservation(fw, { symbol: SYM, price: 1, time: B0 }, '1min', cal, fw.ordering)).toMatchObject({ outcome: 'duplicate' });
  });

  it('an observation the bar classifier files as reconcile (official bucket) is still a valid signal input', () => {
    const st = new SeriesStore(SYM, '1min');
    st.mergeHistory([{ t: B0, o: 100, h: 100, l: 100, c: 100, v: 1 }], true);
    expect(st.applyObservation({ symbol: SYM, price: 100.4, time: s(30) }, cal).kind).toBe('stale-official');
    const e = new SignalEngine();
    e.setRules([rule()]);
    expect(e.ingest({ symbol: SYM, price: 100.4, time: s(30) }, s(30)).status).toBe('accepted');
  });
});
