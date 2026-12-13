import { afterEach, describe, expect, it } from 'vitest';
import { installFakeDom, domStats } from './reliability-fakedom';
import { StubSource, resp, minuteBars, settle, BASE, DAY } from './reliability-stub';
import { SeriesStore } from '../src/core/series';
installFakeDom();
const { TideChart } = await import('../src/sdk/tide');

const mk = (src: StubSource, extra: Record<string, unknown> = {}) =>
  new TideChart(document.body as unknown as HTMLElement, { dataSource: src, symbol: 'AAA', interval: '1min', persistence: false, ...extra } as never);
const priv = (c: unknown) => c as any;

describe('S1 duplicates / out-of-order', () => {
  it('first history page into an EMPTY store keeps the forming (provisional) newest bar', () => {
    const st = new SeriesStore('AAA', '1min');
    const page = minuteBars(5, BASE + 10 * 60_000);
    page[4] = { ...page[4], provisional: true };
    const m = st.mergeHistory(page, true);
    console.log('S1 empty-store merge:', JSON.stringify(m), 'stored', st.length, 'last provisional?', st.last()?.provisional);
    expect(st.length).toBe(5);
  });

  it('same page via the classifier path (non-empty store) keeps it', () => {
    const st = new SeriesStore('AAA', '1min');
    const page = minuteBars(5, BASE + 10 * 60_000);
    st.mergeHistory([page[0]], true);
    page[4] = { ...page[4], provisional: true };
    st.mergeHistory(page.slice(1), true);
    console.log('S1 classifier path stored', st.length, 'last provisional?', st.last()?.provisional);
    expect(st.length).toBe(5);
  });

  it('chart: duplicate + older live ticks do not create bars or move close back', async () => {
    const src = new StubSource();
    const c = mk(src);
    await settle();
    const end = src.clock - 120_000;
    src.hist[0].resolve(resp(minuteBars(100, end)));
    await settle();
    const t = end + 60_000 + 5_000;
    src.push('AAA', { type: 'price', obs: { symbol: 'AAA', price: 200, time: t } as never });
    src.push('AAA', { type: 'price', obs: { symbol: 'AAA', price: 200, time: t } as never }); // dup
    src.push('AAA', { type: 'price', obs: { symbol: 'AAA', price: 210, time: t + 10_000 } as never });
    src.push('AAA', { type: 'price', obs: { symbol: 'AAA', price: 190, time: t + 1_000 } as never }); // older
    const last = priv(c).primary.last();
    expect(priv(c).primary.length).toBe(101);
    expect(last.c).toBe(210);
    expect(last.l).toBe(190);
    expect(c.diagnostics().duplicatesIgnored).toBe(1);
    c.destroy();
  });
});

describe('S2 stale responses after switching', () => {
  it('older-page (loadMore) in flight while switching symbol: paging must work for the new symbol', async () => {
    const src = new StubSource();
    const c = mk(src);
    await settle();
    src.hist[0].resolve(resp(minuteBars(400, src.clock - 60_000)));
    await settle();
    void priv(c).loadMore(priv(c).gen); // user scrolls left: older page requested
    await settle();
    expect(src.pendingFor('AAA').length).toBe(1);
    c.setSeries('BBB'); // switch while the page is in flight
    await settle();
    src.pendingFor('BBB')[0].resolve(resp(minuteBars(400, src.clock - 60_000)));
    await settle();
    const before = src.hist.length;
    const ok = priv(c).loadMore(priv(c).gen);
    await settle();
    console.log('S2 loadingMore after switch =', priv(c).loadingMore, '| new page requests for BBB =', src.hist.length - before, '| diagnostics.render.loadingLeft?', JSON.stringify(c.diagnostics().render).includes('"loadingLeft":true'));
    expect(src.hist.length - before).toBe(1);
    void ok;
    c.destroy();
  });

  it('late history page for the old symbol (source ignores abort) is not merged into the new series', async () => {
    const src = new StubSource();
    const c = mk(src);
    await settle();
    const old = src.hist[0];
    c.setSeries('BBB');
    await settle();
    // a source that ignores the abort signal answers late for AAA
    old.resolve(resp(minuteBars(50, src.clock - 60_000, 60_000, 999)));
    await settle();
    expect(priv(c).primary.length).toBe(0);
    src.pendingFor('BBB')[0].resolve(resp(minuteBars(10, src.clock - 60_000)));
    await settle();
    expect(priv(c).primary.symbol).toBe('BBB');
    expect(priv(c).primary.bars.every((b: any) => b.c < 999)).toBe(true);
    c.destroy();
  });

  it('late SSE tick delivered to the old listener after a switch is ignored', async () => {
    const src = new StubSource();
    const c = mk(src);
    await settle();
    src.hist[0].resolve(resp(minuteBars(10, src.clock - 60_000)));
    await settle();
    const oldListener = [...src.subs.get('AAA')!][0];
    c.setSeries('BBB');
    await settle();
    src.pendingFor('BBB')[0].resolve(resp(minuteBars(10, src.clock - 60_000)));
    await settle();
    const n = priv(c).primary.length;
    oldListener({ type: 'price', obs: { symbol: 'AAA', price: 5000, time: src.clock } as never });
    expect(priv(c).primary.length).toBe(n);
    expect(priv(c).primary.bars.every((b: any) => b.c < 5000)).toBe(true);
    expect(src.subs.get('AAA')!.size).toBe(0);
    c.destroy();
  });

  it('late events/daily answer for the old symbol after a switch (new history still loading / failed)', async () => {
    const src = new StubSource();
    const c = mk(src);
    await settle();
    src.hist[0].resolve(resp(minuteBars(10, src.clock - 60_000)));
    await settle();
    c.toggleEvents(true);
    await settle();
    // events for AAA arrive (one earnings event), then the daily history request goes out
    src.events[0].resolve({ events: [{ id: 'e1', symbol: 'AAA', type: 'earnings', date: '2026-01-20' } as never], issues: [] });
    await settle();
    const daily = src.hist.find((h) => h.req.symbol === 'AAA' && h.req.interval === '1day')!;
    expect(daily).toBeTruthy();
    c.setSeries('BBB');
    await settle();
    // AAA daily answer lands while BBB's first page is still in flight
    daily.resolve(resp(Array.from({ length: 30 }, (_, i) => ({ t: BASE + i * DAY, o: 1, h: 1, l: 1, c: 1, v: 1 })), true));
    await settle();
    // BBB history fails → loadEventDaily(BBB) never runs
    src.pendingFor('BBB')[0].reject(new (await import('../src/data/source')).DataError('provider', 'boom'));
    await settle();
    const notices = priv(c).notices.map((n: any) => `${n.id}:${n.text}`);
    console.log('S2 after switch to BBB: eventDaily.symbol =', priv(c).eventDaily?.symbol, '| eventsLoading =', priv(c).eventsLoading, '| notices =', JSON.stringify(notices));
    expect(priv(c).eventDaily?.symbol ?? null).not.toBe('AAA');
    c.destroy();
  });
});

describe('S3 gaps', () => {
  it('missing bars in history stay missing (no fabricated bars) and are reported as gaps', async () => {
    const src = new StubSource();
    const c = mk(src);
    await settle();
    const page = minuteBars(100, src.clock - 60_000).filter((_, i) => i < 40 || i > 49);
    src.hist[0].resolve(resp(page));
    await settle();
    const d = c.diagnostics();
    console.log('S3 bars', d.bars, 'gaps', d.gaps);
    expect(d.bars).toBe(90);
    expect(d.gaps).toBeGreaterThan(0);
    c.destroy();
  });
});

describe('S4 stream disconnect / reconnect', () => {
  it('retrying → open triggers ONE reconciliation per series; viewport and anchor kept', async () => {
    const src = new StubSource();
    const c = mk(src);
    await settle();
    src.hist[0].resolve(resp(minuteBars(400, src.clock - 60_000)));
    await settle();
    c.resize(800, 400);
    priv(c).setAnchorAtIndex?.(300);
    const vp0 = JSON.stringify(c.getSnapshot().viewport);
    const anchor0 = JSON.stringify(c.getSnapshot().anchor);
    const n0 = src.hist.length;
    src.push('AAA', { type: 'transport', state: 'retrying' });
    src.push('AAA', { type: 'transport', state: 'connecting' });
    src.push('AAA', { type: 'transport', state: 'open' });
    await new Promise((r) => setTimeout(r, 120));
    const reqs = src.hist.slice(n0);
    console.log('S4 reconcile requests after reconnect:', reqs.map((h) => `${h.req.symbol} range=${JSON.stringify(h.req.range)}`));
    expect(reqs.length).toBe(1);
    expect(reqs[0].req.range).toBeTruthy();
    reqs[0].resolve(resp(minuteBars(3, src.clock - 60_000)));
    await settle();
    expect(JSON.stringify(c.getSnapshot().anchor)).toBe(anchor0);
    console.log('S4 viewport before', vp0, 'after', JSON.stringify(c.getSnapshot().viewport));
    c.destroy();
  });

  it('flapping stream (10 break/restore cycles 100 ms apart) — how many reconcile requests?', async () => {
    const src = new StubSource();
    src.autoHistory = (req) => (req.range ? resp(minuteBars(2, src.clock - 60_000)) : null);
    const c = mk(src);
    await settle();
    src.hist[0].resolve(resp(minuteBars(400, src.clock - 60_000)));
    await settle();
    let ranged = 0;
    const orig = src.autoHistory;
    src.autoHistory = (req) => {
      if (req.range) ranged++;
      return orig(req);
    };
    for (let i = 0; i < 10; i++) {
      src.push('AAA', { type: 'transport', state: 'retrying' });
      src.push('AAA', { type: 'transport', state: 'open' });
      await new Promise((r) => setTimeout(r, 100));
    }
    console.log('S4 flapping: range requests =', ranged);
    c.destroy();
  });
});

describe('S5 reload / snapshot', () => {
  const mem = (init: Record<string, string> = {}) => {
    const m = new Map(Object.entries(init));
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
  };
  it('corrupted JSON / throwing storage → defaults, no crash', async () => {
    for (const storage of [mem({ k: '{bad json' }), { getItem: () => { throw new Error('SecurityError'); }, setItem: () => { throw new Error('quota'); }, removeItem: () => {} }]) {
      const src = new StubSource();
      const c = mk(src, { persistence: { key: 'k', storage } });
      await settle();
      expect(c.getSnapshot().symbol).toBe('AAA');
      c.destroy();
    }
  });

  it('restores symbol/interval/anchor/viewport from a saved snapshot', async () => {
    const src = new StubSource();
    src.autoHistory = (req) => resp(minuteBars(400, (req.endBefore ?? src.clock) - 60_000), false);
    const storage = mem();
    const c1 = mk(src, { persistence: { key: 'k', storage } });
    await settle();
    c1.resize(800, 400);
    c1.setSeries('BBB', '5min');
    await settle(10);
    c1.destroy();
    const saved = JSON.parse(storage.m.get('k')!);
    const c2 = mk(src, { persistence: { key: 'k', storage } });
    await settle(10);
    expect(c2.getSnapshot().symbol).toBe('BBB');
    expect(c2.getSnapshot().interval).toBe('5min');
    console.log('S5 saved viewport', JSON.stringify(saved.viewport), 'restored', JSON.stringify(c2.getSnapshot().viewport));
    c2.destroy();
  });

  it('tampered-but-schema-valid snapshot (range.from = 1, anchor at epoch) → how many history requests on load?', async () => {
    const src = new StubSource();
    src.autoHistory = (req) => resp(minuteBars(400, (req.endBefore ?? src.clock) - 60_000), false);
    let n = 0;
    const orig = src.autoHistory;
    src.autoHistory = (req) => {
      n++;
      return orig(req);
    };
    const snap = { schema: 'tide-context', version: 1, symbol: 'AAA', interval: '1min', viewport: { mode: 'range', from: 1, to: src.clock }, anchor: { instant: 1, originBarT: 1, originInterval: '1min' } };
    const c = mk(src, { persistence: { key: 'k', storage: mem({ k: JSON.stringify(snap) }) } });
    await settle(400);
    console.log('S5 history requests on reload with range.from=1 + anchor at epoch:', n, '| bars', priv(c).primary.length);
    c.destroy();
  });
});

describe('S6 two charts on one DataSource', () => {
  it('A switching symbol does not cancel B; one upstream call is shared', async () => {
    const src = new StubSource();
    const a = mk(src);
    const b = mk(src);
    await settle();
    expect(src.hist.length).toBe(1); // coalesced
    a.setSeries('BBB');
    await settle();
    expect(src.hist[0].signal.aborted).toBe(false);
    src.hist[0].resolve(resp(minuteBars(20, src.clock - 60_000)));
    await settle();
    expect(priv(b).primary.length).toBe(20);
    expect(priv(a).primary.length).toBe(0);
    // subscriptions are per chart; A's switch unsubscribed only A
    expect(src.subs.get('AAA')!.size).toBe(1);
    a.destroy();
    expect(src.subs.get('AAA')!.size).toBe(1);
    b.destroy();
    expect(src.activeSubscriptions()).toBe(0);
  });
});

describe('S7 repeated create/destroy', () => {
  afterEach(() => {});
  it('no leaked rAF / observers / window listeners / subscriptions / timers; late answers after destroy are inert', async () => {
    await settle(10);
    const w0 = domStats.winListeners;
    const d0 = domStats.docListeners;
    const ro0 = domStats.roLive;
    const src = new StubSource();
    const writes: string[] = [];
    const storage = { getItem: () => null, setItem: (k: string) => void writes.push(k), removeItem: () => {} };
    const charts = [];
    for (let i = 0; i < 25; i++) {
      const c = mk(src, { persistence: { key: 'k' + i, storage } });
      await settle(2);
      if (src.hist.length) src.hist[src.hist.length - 1].resolve(resp(minuteBars(50, src.clock - 60_000)));
      await settle(2);
      c.toggleEvents(true);
      c.setSeries(i % 2 ? 'BBB' : 'CCC');
      await settle(1);
      charts.push(c);
      c.destroy();
      expect(c.diagnostics().resources).toEqual({ listeners: 0, timeouts: 0, intervals: 0, frames: 0, observers: 0, requests: 0, subscriptions: 0 });
    }
    const writesAtDestroy = writes.length;
    // late answers for everything still pending
    for (const h of src.hist) h.resolve(resp(minuteBars(50, src.clock - 60_000)));
    for (const e of src.events) e.resolve({ events: [], issues: [] });
    for (const sym of src.subs.keys()) src.push(sym, { type: 'price', obs: { symbol: sym, price: 1, time: src.clock } as never });
    await new Promise((r) => setTimeout(r, 600));
    console.log('S7', { rafLive: domStats.rafLive.size, roDelta: domStats.roLive - ro0, winDelta: domStats.winListeners - w0, docDelta: domStats.docListeners - d0, subs: src.activeSubscriptions(), writesAfterDestroy: writes.length - writesAtDestroy, bodyChildren: (document.body as any).childNodes.length });
    expect(domStats.rafLive.size).toBe(0);
    expect(domStats.roLive - ro0).toBe(0);
    expect(domStats.winListeners - w0).toBe(0);
    expect(domStats.docListeners - d0).toBe(0);
    expect(src.activeSubscriptions()).toBe(0);
    expect(writes.length - writesAtDestroy).toBe(0);
    for (const c of charts) expect(priv(c).primary.length).toBe(0);
  });
});
