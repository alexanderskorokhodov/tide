/* Throwaway audit stub DataSource with manually-resolved history/events and a controllable stream. */
import type { DataSource, EventsResponse, HistoryRequest, HistoryResponse, StreamMessage } from '../src/data/source';
import { DataError } from '../src/data/source';
import type { Bar, Instrument } from '../src/core/shared';
import type { CalendarSpec } from '../src/core/market-data';
import { CRYPTO_24X7 } from '../src/data/calendars';

export const DAY = 86_400_000;
export const BASE = Date.UTC(2026, 0, 1);

export function minuteBars(n: number, endT: number, step = 60_000, price = 100): Bar[] {
  return Array.from({ length: n }, (_, i) => {
    const c = price + i * 0.01;
    return { t: endT - (n - 1 - i) * step, o: c, h: c + 0.5, l: c - 0.5, c, v: 10 };
  });
}

export interface PendingHist {
  req: HistoryRequest;
  signal: AbortSignal;
  done: boolean;
  resolve(r: HistoryResponse): void;
  reject(e: unknown): void;
}

export class StubSource implements DataSource {
  hist: PendingHist[] = [];
  events: { symbol: string; signal: AbortSignal; resolve(r: EventsResponse): void; reject(e: unknown): void }[] = [];
  subs = new Map<string, Set<(m: StreamMessage) => void>>();
  subscribeCalls: string[] = [];
  unsubscribeCalls: string[] = [];
  clock = BASE + 30 * DAY;
  autoHistory: ((req: HistoryRequest) => HistoryResponse | null) | null = null;
  instrumentsList: Instrument[] = [
    { symbol: 'AAA', name: 'A', kind: 'crypto', currency: 'USD' } as Instrument,
    { symbol: 'BBB', name: 'B', kind: 'crypto', currency: 'USD' } as Instrument,
    { symbol: 'CCC', name: 'C', kind: 'crypto', currency: 'USD' } as Instrument,
  ];
  capabilities() {
    return { id: 'stub', label: 'stub', intervals: ['1min', '5min', '1h', '1day'] as never, live: true, events: true, attribution: 'stub' };
  }
  async instruments() {
    return this.instrumentsList;
  }
  calendar(_symbol: string): CalendarSpec {
    return CRYPTO_24X7;
  }
  loadHistory(req: HistoryRequest, signal: AbortSignal): Promise<HistoryResponse> {
    if (this.autoHistory) {
      const r = this.autoHistory(req);
      if (r) return Promise.resolve(r);
    }
    return new Promise((resolve, reject) => {
      const e: PendingHist = { req, signal, done: false, resolve: (r) => ((e.done = true), resolve(r)), reject: (x) => ((e.done = true), reject(x)) };
      this.hist.push(e);
      signal.addEventListener('abort', () => reject(new DataError('aborted', 'aborted')), { once: true });
    });
  }
  loadEvents(symbol: string, signal: AbortSignal): Promise<EventsResponse> {
    return new Promise((resolve, reject) => {
      this.events.push({ symbol, signal, resolve, reject });
      signal.addEventListener('abort', () => reject(new DataError('aborted', 'aborted')), { once: true });
    });
  }
  subscribe(symbol: string, listener: (msg: StreamMessage) => void): () => void {
    this.subscribeCalls.push(symbol);
    if (!this.subs.has(symbol)) this.subs.set(symbol, new Set());
    this.subs.get(symbol)!.add(listener);
    let on = true;
    return () => {
      if (!on) return;
      on = false;
      this.unsubscribeCalls.push(symbol);
      this.subs.get(symbol)!.delete(listener);
    };
  }
  push(symbol: string, msg: StreamMessage) {
    for (const l of [...(this.subs.get(symbol) ?? [])]) l(msg);
  }
  now() {
    return this.clock;
  }
  activeSubscriptions() {
    let n = 0;
    for (const s of this.subs.values()) n += s.size;
    return n;
  }
  pendingFor(symbol: string) {
    return this.hist.filter((h) => h.req.symbol === symbol && !h.signal.aborted && !h.done);
  }
}

export const resp = (bars: Bar[], earliestReached = false, at = BASE + 30 * DAY): HistoryResponse => ({ bars, earliestReached, fetchedAt: at, asOf: at, provenance: 'host' });
export const tick = () => new Promise((r) => setTimeout(r, 0));
export async function settle(n = 5) {
  for (let i = 0; i < n; i++) await tick();
}
