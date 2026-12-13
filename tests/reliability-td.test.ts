import { describe, expect, it, vi } from 'vitest';
import { installFakeDom } from './reliability-fakedom';
import { settle } from './reliability-stub';
import { ianaZone } from '../src/platform/zone';
import { TwelveDataSource } from '../src/data/twelveDataSource';
installFakeDom();
const { TideChart } = await import('../src/sdk/tide');

class FakeES {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static all: FakeES[] = [];
  readyState = 0;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeES.all.push(this);
  }
  close() {
    this.readyState = 2;
  }
}
(globalThis as any).EventSource = FakeES;

const pad = (n: number) => String(n).padStart(2, '0');
const fmt = (t: number) => {
  const d = new Date(t);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:00`;
};

describe('Twelve Data source end-to-end (stubbed fetch / EventSource, no network)', () => {
  it('first load during an open bucket: the forming bar the source returns is shown', async () => {
    const now = Date.UTC(2026, 11, 13, 12, 30, 30); // BTC/USD 24x7, mid-minute
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const cur = now - (now % 60_000);
    // provider row for the current, still-forming minute: o=100 h=105 l=95 c=101
    const values = Array.from({ length: 10 }, (_, i) => {
      const t = cur - (9 - i) * 60_000;
      return i === 9 ? { datetime: fmt(t), open: '100', high: '105', low: '95', close: '101', volume: '5' } : { datetime: fmt(t), open: '99', high: '100', low: '98', close: '99.5', volume: '5' };
    });
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ status: 'ok', values }), { status: 200 })) as unknown as typeof fetch;
    const td = new TwelveDataSource(ianaZone);
    const c = new TideChart(document.body as unknown as HTMLElement, { dataSource: td, symbol: 'BTC/USD', interval: '1min', persistence: false, historyCache: false });
    await settle(10);
    const p = (c as any).primary;
    console.log('TD first load: rows from provider =', values.length, '| bars shown =', p.length, '| last bar t == current minute?', p.last()?.t === cur, '| dataState =', c.diagnostics().dataState);
    // first live price in the same (current) minute
    const es = FakeES.all.find((e) => e.url.includes('BTC'))!;
    es.onmessage!({ data: JSON.stringify({ type: 'price', obs: { symbol: 'BTC/USD', price: 102, time: now + 1000 } }) });
    const last = p.last();
    console.log('TD after first tick in the forming minute: last bar =', JSON.stringify({ t: last.t === cur ? 'current' : last.t, o: last.o, h: last.h, l: last.l, c: last.c }));
    c.destroy();
    vi.useRealTimers();
    expect(last.o).toBe(100);
    expect(last.h).toBe(105);
  });

  it('two charts on one source, same symbol → how many EventSource connections? a CLOSED stream → any automatic retry?', async () => {
    FakeES.all = [];
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ status: 'ok', values: [] }), { status: 200 })) as unknown as typeof fetch;
    const td = new TwelveDataSource(ianaZone);
    const msgs: string[] = [];
    const off1 = td.subscribe('BTC/USD', (m) => msgs.push(JSON.stringify(m)));
    const off2 = td.subscribe('BTC/USD', () => {});
    console.log('TD two subscribes to the same symbol → EventSource count =', FakeES.all.length, '| activeSubscriptions =', td.activeSubscriptions());
    const es = FakeES.all[0];
    es.readyState = 2; // server answered non-200 / not text/event-stream: the browser gives up
    es.onerror!();
    await new Promise((r) => setTimeout(r, 50));
    console.log('TD after CLOSED error: messages =', msgs.filter((m) => m.includes('transport')), '| new EventSources =', FakeES.all.length - 2);
    off1();
    off2();
    expect(FakeES.all.length).toBe(2);
  });
});
