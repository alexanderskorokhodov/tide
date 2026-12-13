// Tide Engineering Report stand. Two separate measurements, never mixed:
//
//  1. ENGINE (local, synthetic, deterministic): the same generated bars on every run, manual
//     ingestion through the PUBLIC SDK only (createTide, setHistory, pushLiveUpdate, DOM events).
//     No network, no provider, no VPN: these numbers are Tide's own cost.
//  2. END-TO-END (real Twelve Data through the local adapter): what the user waits for, split into
//     the external part (API round trip, from Resource Timing) and the rest. Costs API credits,
//     runs only on an explicit click.
//
// Frame cost = time between two rAF callbacks that bracket the chart's own frame callback:
// A is registered before the input, the chart registers its frame while handling the input,
// B is registered after it; callbacks run in registration order inside one frame. Every sample
// is also recorded as a User Timing measure (`tide-bench:<metric>`), visible in DevTools.
import { createTide, TwelveDataSource, type Bar, type Tide, type TideOptions } from '../src/sdk/index';

declare const __TIDE_BUILD__: { commit: string; dirty: boolean; builtAt: string } | undefined;

const SIZES = (new URLSearchParams(location.search).get('sizes')?.split(',').map(Number).filter((n) => n > 0) ?? [1500, 10_000, 50_000]);
const FRAMES = 60;
const REPEATS = 15;
const out = document.getElementById('out')!;
const table = document.getElementById('table')!;
const status = document.getElementById('status')!;
const host = document.getElementById('chart')!;

type Stats = { n: number; p50: number; p95: number; max: number; mean: number };
const r3 = (v: number) => Math.round(v * 1000) / 1000;
const stats = (xs: number[]): Stats => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
  return { n: s.length, p50: r3(q(0.5)), p95: r3(q(0.95)), max: r3(s[s.length - 1]), mean: r3(s.reduce((a, b) => a + b, 0) / s.length) };
};

const frame = () => new Promise<number>((r) => requestAnimationFrame(r));
const settle = async () => {
  await frame();
  await frame();
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let seq = 0;
/** Record one sample as a User Timing measure and return its duration. */
function record(metric: string, start: number, end = performance.now()): number {
  const id = `${metric}#${++seq}`;
  performance.mark(`${id}:s`, { startTime: start });
  performance.mark(`${id}:e`, { startTime: end });
  performance.measure(`tide-bench:${metric}`, `${id}:s`, `${id}:e`);
  performance.clearMarks(`${id}:s`);
  performance.clearMarks(`${id}:e`);
  return end - start;
}

/** Input handled synchronously, then the frame it scheduled: { input, frame, total } in ms. */
function measure(metric: string, input: () => void): Promise<{ frame: number; input: number; total: number }> {
  return new Promise((resolve) => {
    let t0 = 0;
    requestAnimationFrame(() => (t0 = performance.now()));
    const s = performance.now();
    input();
    const inputMs = performance.now() - s;
    requestAnimationFrame(() => {
      const end = performance.now();
      const frameMs = end - t0;
      record(metric, s, s + inputMs + frameMs);
      resolve({ frame: frameMs, input: inputMs, total: inputMs + frameMs });
    });
  });
}

/** Long tasks (> 50 ms main-thread blocks) seen while a block of work runs. */
function longTasks(): { stop(): { count: number; totalMs: number; maxMs: number } } {
  const seen: number[] = [];
  let obs: PerformanceObserver | null = null;
  try {
    obs = new PerformanceObserver((l) => l.getEntries().forEach((e) => seen.push(e.duration)));
    obs.observe({ type: 'longtask', buffered: false });
  } catch {
    obs = null;
  }
  return {
    stop() {
      obs?.disconnect();
      return { count: seen.length, totalMs: r3(seen.reduce((a, b) => a + b, 0)), maxMs: r3(Math.max(0, ...seen)) };
    },
  };
}

/** Deterministic random walk (LCG), 1-minute bars, 24×7 UTC calendar. */
function makeBars(n: number): Bar[] {
  let seed = 42;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const t0 = Date.UTC(2026, 0, 1);
  const bars: Bar[] = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    const o = p;
    const c = Math.max(1, o * (1 + (rnd() - 0.5) * 0.004));
    const h = Math.max(o, c) * (1 + rnd() * 0.001);
    const l = Math.min(o, c) * (1 - rnd() * 0.001);
    bars.push({ t: t0 + i * 60_000, o, h, l, c, v: Math.round(1000 + rnd() * 9000) });
    p = c;
  }
  return bars;
}

const heap = () => (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? null;
const mb = (b: number | null) => (b === null ? null : Math.round((b / 2 ** 20) * 10) / 10);

/** In-memory storage port: state recovery is measured without localStorage I/O noise. */
function memStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}

/**
 * Mount with an explicit size: in a background tab ResizeObserver fires only on throttled real
 * frames, so without this the first layout (and every input before it) would wait for the browser,
 * not for Tide. A host that knows its size does the same through the public resize().
 */
function mount(opts: TideOptions): Tide {
  const t = createTide(host, opts);
  t.resize(host.clientWidth, host.clientHeight);
  return t;
}

/** Frames until the chart has drawn more base frames than `before` (Rendering ends there). */
async function drawn(t: Tide, before: number, maxFrames = 30): Promise<boolean> {
  for (let i = 0; i < maxFrames; i++) {
    if (t.getDiagnostics().renders > before) return true;
    await frame();
  }
  return t.getDiagnostics().renders > before;
}

const manual = (extra: Partial<TideOptions> = {}): TideOptions => ({
  persistence: false,
  instruments: [{ symbol: 'BENCH', name: 'Bench series', exchange: 'Bench', currency: 'USD', timezone: 'UTC', kind: 'other' }],
  symbol: 'BENCH',
  interval: '1min',
  features: { overview: true, volume: true },
  ...extra,
});

// ------------------------------------------------------------------ ENGINE
async function engineSize(n: number) {
  const bars = makeBars(n);
  const init: number[] = [];
  const proc: number[] = [];
  const render: number[] = [];
  let notDrawn = 0;
  // Engine Initialization / Data Processing / Rendering: fresh instance each repeat
  for (let k = 0; k < REPEATS; k++) {
    host.innerHTML = '';
    await settle();
    // Engine Initialization = createTide + layout → first (empty) frame drawn
    const s0 = performance.now();
    const t = mount(manual());
    await drawn(t, 0);
    init.push(record('engine-init', s0));
    // Data Processing = setHistory (sync); Rendering = setHistory → the frame that shows the bars
    const before = t.getDiagnostics().renders;
    const s = performance.now();
    t.setHistory(bars, { symbol: 'BENCH', interval: '1min' });
    proc.push(record('data-processing', s));
    if (!(await drawn(t, before))) notDrawn++;
    render.push(record('rendering', s));
    t.destroy();
  }

  host.innerHTML = '';
  const heap0 = heap();
  const tide = mount(manual());
  (window as unknown as { __tideBenchChart: Tide }).__tideBenchChart = tide; // inspection hook (stand only)
  tide.setHistory(bars, { symbol: 'BENCH', interval: '1min' });
  await drawn(tide, 0);
  await settle();
  const heapLoaded = heap();
  const overlay = host.querySelector('.tide-overlay') as HTMLCanvasElement;
  const rect = overlay.getBoundingClientRect();
  const wheel = (dx: number, dy: number) =>
    overlay.dispatchEvent(new WheelEvent('wheel', { deltaX: dx, deltaY: dy, clientX: rect.left + rect.width * 0.6, clientY: rect.top + 100, bubbles: true, cancelable: true }));
  const move = (x: number, y: number) =>
    overlay.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, pointerType: 'mouse', clientX: rect.left + x, clientY: rect.top + y, bubbles: true }));

  const series = async (metric: string, step: (k: number) => void, frames = FRAMES) => {
    await settle();
    const d0 = tide.getDiagnostics();
    const lt = longTasks();
    const tot: number[] = [];
    const fr: number[] = [];
    const inp: number[] = [];
    for (let k = 0; k < frames; k++) {
      const m = await measure(metric, () => step(k));
      tot.push(m.total);
      fr.push(m.frame);
      inp.push(m.input);
      await frame();
    }
    const d1 = tide.getDiagnostics();
    // a scenario that never repaints measures nothing: the render counts make that visible
    return { total: stats(tot), frame: stats(fr), input: stats(inp), longTasks: lt.stop(), renders: { base: d1.renders - d0.renders, overlay: d1.overlayRenders - d0.overlayRenders } };
  };

  // UI Response: a toolbar control → the frame that shows the result (chart type toggle)
  const typeBtn = host.querySelector('[aria-label^="Тип"]') as HTMLButtonElement;
  const uiResponse = await series('ui-response', () => typeBtn.click(), 20);
  const pan = await series('interaction:pan', (k) => wheel(k % 2 ? -6 : 6, 0));
  const zoom = await series('interaction:zoom', (k) => wheel(0, k % 2 ? -60 : 60));
  const crosshair = await series('interaction:crosshair', (k) => move(100 + (k % 40) * 15, 80 + (k % 7) * 20));
  move(-50, -50);
  overlay.dispatchEvent(new PointerEvent('pointerleave', { pointerId: 1, pointerType: 'mouse', bubbles: false }));
  const last = bars[bars.length - 1];
  let price = last.c;
  // ticks go into the NEXT bucket: the last history bar is official and never changed by a tick
  // (update classifier, ADR-0014); first tick appends, the rest replace the forming bar in place
  let t = last.t + 60_000 + 1000;
  const live = await series('live-update', (k) => {
    price *= 1 + (k % 2 ? 0.0003 : -0.00025);
    t += 500;
    tide.pushLiveUpdate({ symbol: 'BENCH', price, time: t });
  });
  const liveUpdates = { ...(tide.getDiagnostics().updates ?? {}), partialFrames: tide.getDiagnostics().render?.partialFrames ?? null };
  // idle: nothing should repaint without input (let the 300 ms wheel-commit frame pass first)
  await sleep(500);
  await settle();
  const d0 = tide.getDiagnostics();
  await sleep(2000);
  const d1 = tide.getDiagnostics();
  tide.destroy();
  const after = tide.getDiagnostics();
  await settle();
  const heapAfter = heap();
  return {
    bars: n,
    engineInitMs: stats(init),
    dataProcessingMs: stats(proc),
    renderingMs: stats(render),
    renderingNotDrawn: notDrawn,
    uiResponseMs: uiResponse,
    interaction: { pan, zoom, crosshair },
    liveUpdateMs: live,
    liveUpdates,
    idle2s: { baseRenders: d1.renders - d0.renders, overlayRenders: d1.overlayRenders - d0.overlayRenders },
    memory: {
      heapBeforeMB: mb(heap0),
      heapLoadedMB: mb(heapLoaded),
      heapAfterDestroyMB: mb(heapAfter),
      resourcesAfterDestroy: after.resources,
      allResourcesReleased: Object.values(after.resources).every((v) => v === 0),
    },
  };
}

/** State Recovery: a new instance restores the saved research context (snapshot → first frame). */
async function stateRecovery() {
  const bars = makeBars(10_000);
  const storage = memStorage();
  host.innerHTML = '';
  const a = mount(manual({ persistence: { key: 'bench', storage } }));
  a.setHistory(bars, { symbol: 'BENCH', interval: '1min' });
  await settle();
  a.setAnchor({ time: bars[bars.length - 500].t });
  a.setChartType('line');
  await settle();
  a.destroy();
  const xs: number[] = [];
  let restored = true;
  for (let k = 0; k < REPEATS; k++) {
    host.innerHTML = '';
    await settle();
    const s = performance.now();
    const t = mount(manual({ persistence: { key: 'bench', storage } }));
    t.setHistory(bars, { symbol: 'BENCH', interval: '1min' });
    await drawn(t, 0);
    xs.push(record('state-recovery', s));
    const snap = t.getSnapshot() as unknown as { chartType?: string; anchor?: unknown };
    restored &&= snap.chartType === 'line' && !!snap.anchor;
    t.destroy();
  }
  return { bars: 10_000, ms: stats(xs), contextRestored: restored };
}

/** Memory & Cleanup: repeated create/destroy must not grow the heap or leave resources. */
async function cleanupCycles(cycles = 30) {
  const bars = makeBars(10_000);
  host.innerHTML = '';
  await settle();
  (globalThis as { gc?: () => void }).gc?.();
  const h0 = heap();
  let leaked = 0;
  for (let k = 0; k < cycles; k++) {
    const t = mount(manual());
    t.setHistory(bars, { symbol: 'BENCH', interval: '1min' });
    await drawn(t, 0);
    t.destroy();
    if (!Object.values(t.getDiagnostics().resources).every((v) => v === 0)) leaked++;
    host.innerHTML = '';
  }
  await sleep(500);
  (globalThis as { gc?: () => void }).gc?.();
  const h1 = heap();
  return { cycles, instancesWithLeftResources: leaked, heapStartMB: mb(h0), heapEndMB: mb(h1), heapDeltaMB: h0 === null || h1 === null ? null : mb(h1 - h0), note: 'heap via performance.memory (Chromium); without forced GC the delta includes collectable garbage' };
}

function device() {
  const nav = navigator as Navigator & { deviceMemory?: number };
  return {
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemoryGB: nav.deviceMemory ?? null,
    dpr: window.devicePixelRatio,
    screen: `${screen.width}×${screen.height}`,
    chartCss: `${host.clientWidth}×${host.clientHeight}`,
    visibility: document.visibilityState,
    scheduler: (window as unknown as { __tideBenchScheduler?: string }).__tideBenchScheduler ?? 'requestAnimationFrame',
    timerResolutionMs: timerResolution(),
  };
}
function timerResolution(): number {
  let min = Infinity;
  for (let i = 0; i < 50; i++) {
    const a = performance.now();
    let b = a;
    while (b === a) b = performance.now();
    min = Math.min(min, b - a);
  }
  return r3(min);
}

async function runEngine() {
  const result = {
    kind: 'tide-engineering-report/engine',
    at: new Date().toISOString(),
    build: typeof __TIDE_BUILD__ === 'undefined' ? null : __TIDE_BUILD__,
    device: device(),
    method: { dataset: 'deterministic LCG random walk, 1-min bars, 24×7 UTC (identical every run)', repeats: REPEATS, framesPerInteraction: FRAMES, network: 'none' },
    sizes: [] as unknown[],
    stateRecovery: null as unknown,
    cleanup: null as unknown,
  };
  for (const n of SIZES) {
    status.textContent = `Движок: ${n} баров…`;
    result.sizes.push(await engineSize(n));
  }
  status.textContent = 'Движок: восстановление контекста…';
  result.stateRecovery = await stateRecovery();
  status.textContent = 'Движок: create/destroy…';
  result.cleanup = await cleanupCycles();
  host.innerHTML = '';
  return result;
}

// ------------------------------------------------------------------ END-TO-END (Twelve Data)
async function runE2E() {
  const cap = await TwelveDataSource.available();
  if (!cap.available) return { kind: 'tide-engineering-report/e2e', skipped: `Twelve Data недоступен: ${cap.reason ?? ''}` };
  const source = new TwelveDataSource();
  const runs: unknown[] = [];
  const plan: { symbol: string; interval: '1day' | '1h' }[] = [
    { symbol: 'AAPL', interval: '1day' },
    { symbol: 'MSFT', interval: '1day' },
    { symbol: 'SPY', interval: '1h' },
  ];
  for (const p of plan) {
    host.innerHTML = '';
    await settle();
    performance.clearResourceTimings();
    const s = performance.now();
    const firstFrame = new Promise<number>((resolve) => {
      const t = createTide(host, { dataSource: source, persistence: false, historyCache: false, symbol: p.symbol, interval: p.interval, features: { events: false } });
      const off = t.subscribe('ready', () => {
        off();
        requestAnimationFrame(() => resolve(performance.now()));
      });
      (runs as unknown[]).push(t);
    });
    const end = await Promise.race([firstFrame, sleep(90_000).then(() => NaN)]);
    const t = runs.pop() as Tide;
    const api = performance
      .getEntriesByType('resource')
      .filter((e) => e.name.includes('/api/td/time_series'))
      .map((e) => e as PerformanceResourceTiming);
    const first = api[0];
    const e2e = end - s;
    const apiMs = first ? first.responseEnd - first.startTime : null;
    const marks = performance.getEntriesByType('mark').filter((m) => m.name.startsWith('tide:') && m.startTime >= s);
    runs.push({
      ...p,
      endToEndMs: r3(e2e),
      apiRoundTripMs: apiMs === null ? null : r3(apiMs),
      apiServerWaitMs: first ? r3(first.responseStart - first.requestStart) : null,
      apiCalls: api.length,
      tideShareMs: apiMs === null || !Number.isFinite(e2e) ? null : r3(e2e - apiMs),
      sdkMarks: marks.map((m) => ({ name: m.name, atMs: r3(m.startTime - s) })),
      dataState: t.getDiagnostics().dataState,
    });
    t.destroy();
  }
  host.innerHTML = '';
  return {
    kind: 'tide-engineering-report/e2e',
    at: new Date().toISOString(),
    build: typeof __TIDE_BUILD__ === 'undefined' ? null : __TIDE_BUILD__,
    device: device(),
    method: 'createTide(dataSource=Twelve Data, no browser cache) → ready → next frame. API round trip = Resource Timing of the first /api/td/time_series (local adapter + Twelve Data + network; the adapter may answer from its own cache). Tide share = end-to-end − API.',
    runs,
  };
}

// ------------------------------------------------------------------ report
type Row = [metric: string, scope: 'Tide' | 'Внешнее' | 'Сквозное', value: string, note?: string];
const fmt = (s: Stats | undefined) => (s ? `p50 ${s.p50} · p95 ${s.p95} мс (n=${s.n})` : '—');

function rows(engine: Awaited<ReturnType<typeof runEngine>> | null, e2e: Record<string, unknown> | null): Row[] {
  const r: Row[] = [];
  if (engine) {
    for (const z of engine.sizes as Awaited<ReturnType<typeof engineSize>>[]) {
      const b = `${z.bars.toLocaleString('ru-RU')} баров`;
      r.push([`Engine Initialization · ${b}`, 'Tide', fmt(z.engineInitMs)]);
      r.push([`Data Processing · ${b}`, 'Tide', fmt(z.dataProcessingMs), 'setHistory: нормализация, индексы, масштабы']);
      r.push([`Rendering · ${b}`, 'Tide', fmt(z.renderingMs), 'setHistory → первый кадр']);
      r.push([`UI Response · ${b}`, 'Tide', fmt(z.uiResponseMs.total), `клик по контролу → кадр · кадров ${z.uiResponseMs.renders.base}`]);
      const drew = (x: { renders: { base: number; overlay: number } }) => `кадров ${x.renders.base}/${x.renders.overlay}`;
      r.push([`Interaction: pan · ${b}`, 'Tide', fmt(z.interaction.pan.total), drew(z.interaction.pan)]);
      r.push([`Interaction: zoom · ${b}`, 'Tide', fmt(z.interaction.zoom.total), drew(z.interaction.zoom)]);
      r.push([`Interaction: crosshair · ${b}`, 'Tide', fmt(z.interaction.crosshair.total), drew(z.interaction.crosshair)]);
      r.push([`Live Update Processing · ${b}`, 'Tide', fmt(z.liveUpdateMs.total), `pushLiveUpdate → кадр · ${drew(z.liveUpdateMs)}`]);
      r.push([`Memory · ${b}`, 'Tide', `heap ${z.memory.heapLoadedMB ?? '—'} МБ · после destroy ресурсы ${z.memory.allResourcesReleased ? '0 ✓' : 'НЕ 0'}`, `idle 2 с: перерисовок ${z.idle2s.baseRenders}/${z.idle2s.overlayRenders}`]);
    }
    const sr = engine.stateRecovery as Awaited<ReturnType<typeof stateRecovery>>;
    r.push([`State Recovery · ${sr.bars} баров`, 'Tide', fmt(sr.ms), sr.contextRestored ? 'контекст восстановлен ✓' : 'контекст НЕ восстановлен']);
    const c = engine.cleanup as Awaited<ReturnType<typeof cleanupCycles>>;
    r.push([`Cleanup · ${c.cycles} create/destroy`, 'Tide', `остались ресурсы у ${c.instancesWithLeftResources} · Δheap ${c.heapDeltaMB ?? '—'} МБ`]);
  }
  if (e2e && Array.isArray(e2e.runs)) {
    for (const x of e2e.runs as { symbol: string; interval: string; endToEndMs: number; apiRoundTripMs: number | null; tideShareMs: number | null }[]) {
      r.push([`API Round Trip · ${x.symbol} ${x.interval}`, 'Внешнее', x.apiRoundTripMs === null ? '—' : `${x.apiRoundTripMs} мс`, 'сеть · адаптер · Twelve Data']);
      r.push([`End-to-End · ${x.symbol} ${x.interval}`, 'Сквозное', `${x.endToEndMs} мс`, x.tideShareMs === null ? '' : `из них вне API ${x.tideShareMs} мс`]);
    }
  } else if (e2e?.skipped) r.push(['End-to-End', 'Сквозное', String(e2e.skipped)]);
  return r;
}

let lastEngine: Awaited<ReturnType<typeof runEngine>> | null = null;
let lastE2E: Record<string, unknown> | null = null;

function show() {
  const esc = (t: string) => t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
  table.innerHTML = `<table><thead><tr><th>Метрика</th><th>Зона</th><th>Результат</th><th>Примечание</th></tr></thead><tbody>${rows(lastEngine, lastE2E)
    .map(([m, z, v, n]) => `<tr><td>${esc(m)}</td><td class="z-${z === 'Tide' ? 'tide' : 'ext'}">${z}</td><td>${esc(v)}</td><td>${esc(n ?? '')}</td></tr>`)
    .join('')}</tbody></table>`;
  const report = { engine: lastEngine, endToEnd: lastE2E };
  out.textContent = JSON.stringify(report, null, 2);
  (window as unknown as { __tideBench: unknown }).__tideBench = report;
  const a = document.getElementById('download') as HTMLAnchorElement;
  a.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
  a.download = `tide-engineering-report-${new Date().toISOString().slice(0, 10)}.json`;
  a.hidden = false;
}

document.getElementById('run')!.addEventListener('click', async () => {
  lastEngine = await runEngine();
  status.textContent = 'Готово: движок.';
  show();
});
document.getElementById('run-e2e')!.addEventListener('click', async () => {
  status.textContent = 'Сквозная загрузка через Twelve Data…';
  lastE2E = await runE2E();
  status.textContent = 'Готово: сквозная загрузка.';
  show();
});
const qs = new URLSearchParams(location.search);
(window as unknown as { __tideBenchApi: unknown }).__tideBenchApi = { createTide, makeBars, manual }; // inspection hook (stand only)
if (qs.has('auto')) void (async () => {
  if (qs.has('hold')) return;
  lastEngine = await runEngine();
  if (qs.has('e2e')) lastE2E = await runE2E();
  status.textContent = 'Готово.';
  show();
})();
