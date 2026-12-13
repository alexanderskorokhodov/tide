import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { twelveDataAdapter } from '../server/twelveDataAdapter';

class FakeWS extends EventTarget {
  static created = 0;
  static mode: 'fail' | 'flap' = 'fail';
  readyState = 0;
  sent: string[] = [];
  constructor(_url: string) {
    super();
    FakeWS.created++;
    setTimeout(() => {
      if (FakeWS.mode === 'flap') {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      }
      setTimeout(() => {
        this.readyState = 3;
        this.dispatchEvent(new Event('close'));
      }, 50);
    }, 10);
  }
  send(s: string) {
    this.sent.push(s);
  }
  close() {
    this.readyState = 3;
  }
}

function connectClient(mw: Function, symbol: string) {
  const req = Object.assign(new EventEmitter(), { url: `/api/td/stream?symbol=${symbol}` });
  const out: string[] = [];
  const res = { writeHead: () => {}, write: (s: string) => void out.push(s), end: () => {}, setHeader: () => {} };
  void mw(req, res, () => {});
  return { req, out };
}

describe('server SSE bridge: upstream reconnect policy', () => {
  for (const mode of ['fail', 'flap'] as const) {
    it(`upstream ${mode}s repeatedly → reconnect cadence over 5 minutes (one SSE client)`, async () => {
      vi.useFakeTimers();
      const g = globalThis as any;
      const prev = g.WebSocket;
      g.WebSocket = FakeWS;
      FakeWS.created = 0;
      FakeWS.mode = mode;
      let mw: Function = () => {};
      const plugin = twelveDataAdapter(() => 'not-a-real-key') as any;
      plugin.configureServer({ middlewares: { use: (fn: Function) => (mw = fn) } });
      const c = connectClient(mw, 'AAPL');
      await vi.advanceTimersByTimeAsync(300_000);
      const msgs = c.out.map((s) => JSON.parse(s.slice(6)));
      const opens = msgs.filter((m) => m.state === 'open').length;
      const retrying = msgs.filter((m) => m.state === 'retrying').length;
      console.log(`server ${mode}: upstream WebSocket connections in 5 min = ${FakeWS.created}; SSE 'open' broadcasts = ${opens}; 'retrying' = ${retrying}`);
      c.req.emit('close');
      g.WebSocket = prev;
      vi.useRealTimers();
      expect(FakeWS.created).toBeLessThan(30); // a backoff would keep this far below 100
    });
  }
});
