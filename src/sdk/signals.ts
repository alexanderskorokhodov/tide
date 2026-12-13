/**
 * SDK glue for the Signal Engine (ADR-0013). Owns one pure SignalEngine per Tide instance and
 * connects it to what the instance already has — the observations it receives (stream or host
 * pushLiveUpdate), transport breaks, the host clock and the chart frame. No transport, timer or
 * storage of its own: monitoring lives exactly as long as the instance and its subscriptions.
 */
import { SignalEngine, type SetRulesResult, type SignalEngineState, type SignalOccurrence } from '../core/signals';
import type { Bar, Interval, PriceObservation } from '../core/shared';
import { bucketOf, indexOfTime, receiptBucket, type SessionCalendar } from '../core/market-data';
import { isReceiptInterval } from '../core/shared';
import type { SignalMark } from '../render/chartRenderer';

export interface SignalsState extends SignalEngineState {
  /** Symbols this instance currently receives observations for (primary + comparisons). */
  observing: string[];
}

export class SignalRuntime {
  private readonly engine = new SignalEngine();

  constructor(
    /** Called once per occurrence, synchronously, after the observation was ingested. */
    private readonly onFire: (o: SignalOccurrence) => void,
  ) {}

  get active(): boolean {
    return this.engine.watchedSymbols().length > 0;
  }

  setRules(rules: readonly unknown[]): SetRulesResult {
    return this.engine.setRules(rules);
  }

  /** Every valid observation, before and regardless of how the bar classifier files it. `receivedAt` = host clock on arrival. */
  observe(obs: PriceObservation, receivedAt: number): number {
    if (!this.active) return 0;
    const r = this.engine.ingest(obs, receivedAt);
    for (const o of r.occurrences) this.onFire(o);
    return r.occurrences.length;
  }

  /** Transport break (reconnect) — for one symbol or all. */
  discontinuity(symbol: string | null): void {
    if (this.active) this.engine.discontinuity(symbol);
  }

  state(observing: string[]): SignalsState {
    return { ...this.engine.state(), observing };
  }

  /** Project occurrences for `symbol` onto the bars of the current interval (by time, not index). */
  marks(symbol: string, bars: readonly Bar[], interval: Interval, cal: SessionCalendar): SignalMark[] {
    const out: SignalMark[] = [];
    if (!bars.length) return out;
    for (const o of this.engine.occurrences()) {
      if (o.symbol !== symbol) continue;
      // the bar a price belongs to is decided by its source time (same rule as the bar classifier);
      // receipt-time second bars (ADR-0015) use the receipt time, the same clock as their keys
      const t = isReceiptInterval(interval) ? receiptBucket(o.current.receivedAt, interval) : bucketOf(o.current.sourceTime, interval, cal);
      if (t === null) continue;
      const index = indexOfTime(bars, t);
      if (index < 0) continue;
      out.push({ id: o.id, index, price: o.current.price, changePct: o.changePct, direction: o.direction });
    }
    return out;
  }

  clear(): void {
    this.engine.clear();
  }
}
