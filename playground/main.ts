/**
 * Playground = a host application. It uses Tide ONLY through the public SDK entry
 * (createTide + exported data sources). The developer panel is host-side tooling and not
 * part of the product UI.
 */
import { createTide, TwelveDataSource, type Tide, type TideDiagnostics, type DataSource, type TideEventName } from '../src/sdk/index';

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const MAIN_KEY = 'tide:playground:local-user:main:twelvedata';
const SECOND_KEY = 'tide:playground:local-user:second:twelvedata';

// ---------------------------------------------------------------- data source (host-owned)
// Real market data only: Twelve Data through the local server adapter (the key never reaches the page).
let unavailable = '';

// ---------------------------------------------------------------- instances
interface Inst {
  name: string;
  el: HTMLElement;
  key: string;
  tide: Tide | null;
  last: TideDiagnostics | null;
}
const insts: Inst[] = [
  { name: 'main', el: $('#chart-1'), key: MAIN_KEY, tide: null, last: null },
  { name: 'second', el: $('#chart-2'), key: SECOND_KEY, tide: null, last: null },
];
const log: string[] = [];
let source: DataSource;

function mount(inst: Inst, defaults: { symbol?: string } = {}): void {
  if (inst.tide) return;
  const t = createTide(inst.el, {
    dataSource: source,
    persistence: { key: inst.key },
    symbol: defaults.symbol ?? 'AAPL',
    interval: '1day',
    theme: 'auto',
    locale: 'ru-RU',
  });
  const events: TideEventName[] = [
    'ready',
    'instrumentChange',
    'timeframeChange',
    'rangeChange',
    'pointSelect',
    'anchorChange',
    'comparisonChange',
    'eventSelect',
    'eventCompareChange',
    'persistence',
    'error',
    'destroy',
  ];
  for (const ev of events) {
    t.subscribe(ev, (p) => {
      const line = `${new Date().toLocaleTimeString()} [${inst.name}] ${ev} ${short(p)}`;
      log.unshift(line);
      if (log.length > 40) log.pop();
    });
  }
  inst.tide = t;
}

function short(p: unknown): string {
  const s = JSON.stringify(p, (k, v) => (k === 'bar' && v ? `${v.c}` : v));
  return s && s.length > 140 ? `${s.slice(0, 140)}…` : (s ?? '');
}

function destroy(inst: Inst): void {
  if (!inst.tide) return;
  inst.tide.destroy();
  inst.last = inst.tide.getDiagnostics(); // post-destroy state: resources must be zero
  inst.tide = null;
}

// ---------------------------------------------------------------- dev panel
const dev = $('#pg-dev');
const devToggle = $('#pg-dev-toggle');
devToggle.addEventListener('click', () => {
  dev.hidden = !dev.hidden;
  devToggle.setAttribute('aria-expanded', String(!dev.hidden));
  sessionStorage.setItem('tide-pg:dev', dev.hidden ? '0' : '1');
  requestAnimationFrame(() => insts.forEach((i) => i.tide?.resize()));
});
if (sessionStorage.getItem('tide-pg:dev') === '1') {
  dev.hidden = false;
  devToggle.setAttribute('aria-expanded', 'true');
}

function buildDev(): void {
  dev.innerHTML = `
    <h3>Страница / экземпляры</h3>
    <div>
      <button data-cmd="reload">Reload</button>
      Resize: <button data-cmd="w-full">Full</button><button data-cmd="w-768">768</button><button data-cmd="w-375">375</button>
    </div>
    <div>
      <button data-cmd="spawn2">+ 2-й экземпляр</button><button data-cmd="destroy2">Destroy 2-й</button>
      <button data-cmd="destroy1">Destroy main</button><button data-cmd="mount1">Mount main</button>
    </div>
    <div>
      <button data-cmd="clear">Очистить сохранённое</button><button data-cmd="corrupt">Повредить сохранённое + reload</button>
    </div>
    <h3>Диагностика</h3>
    <div id="pg-diag"></div>
    <h3>События SDK</h3>
    <div id="pg-log" class="pg-log"></div>`;
  dev.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('[data-cmd]') as HTMLElement | null;
    if (!b) return;
    run(b.dataset.cmd!);
    renderDev();
  });
}

function run(cmd: string): void {
  const host = $('.pg-host');
  switch (cmd) {
    case 'reload':
      location.reload();
      return;
    case 'w-full':
      host.style.maxWidth = '';
      return;
    case 'w-768':
      host.style.maxWidth = '768px';
      return;
    case 'w-375':
      host.style.maxWidth = '375px';
      return;
    case 'spawn2':
      $('#chart-2-wrap').hidden = false;
      mount(insts[1], { symbol: 'MSFT' });
      return;
    case 'destroy2':
      destroy(insts[1]);
      $('#chart-2-wrap').hidden = true;
      return;
    case 'destroy1':
      return destroy(insts[0]);
    case 'mount1':
      return mount(insts[0]);
    case 'clear':
      localStorage.removeItem(MAIN_KEY);
      localStorage.removeItem(SECOND_KEY);
      location.reload();
      return;
    case 'corrupt':
      localStorage.setItem(MAIN_KEY, '{"schema":"tide-context","version":1,"symbol":');
      location.reload();
      return;
  }
}

function renderDev(): void {
  if (dev.hidden) return;
  const rows: string[] = [];
  const fmtT = (t: number | null) => (t ? new Date(t).toLocaleTimeString() : '—');
  rows.push(`<tr><td>Источник</td><td>Twelve Data · локальный адаптер /api/td</td></tr>`);
  for (const inst of insts) {
    const d = inst.tide ? inst.tide.getDiagnostics() : inst.last;
    if (!d) continue;
    const res = Object.entries(d.resources)
      .map(([k, v]) => `${k}:${v}`)
      .join(' ');
    const zero = Object.values(d.resources).every((v) => v === 0);
    rows.push(`<tr><td colspan="2"><strong>Экземпляр ${inst.name} #${d.instanceId}</strong> ${d.destroyed ? `<span class="${zero ? 'pg-ok' : 'pg-bad'}">destroyed · ресурсы ${zero ? '0 ✓' : 'НЕ освобождены'}</span>` : ''}</td></tr>`);
    rows.push(`<tr><td>Ряд</td><td>${d.symbol} ${d.interval} · баров ${d.bars}${Object.keys(d.compareBars).length ? ` · сравнение ${JSON.stringify(d.compareBars)}` : ''} · daily для событий ${d.eventDailyBars}</td></tr>`);
    rows.push(`<tr><td>Состояние</td><td>${d.transport} / ${d.dataState} · посл. обновление ${fmtT(d.lastUpdateAt)}</td></tr>`);
    rows.push(`<tr><td>Подписки экз.</td><td>${d.instanceSubscriptions}</td></tr>`);
    rows.push(`<tr><td>Отрисовки</td><td>base ${d.renders} · overlay ${d.overlayRenders}</td></tr>`);
    rows.push(`<tr><td>Локальное состояние</td><td>${d.stateBytes} B · записей ${d.stateWrites}</td></tr>`);
    rows.push(`<tr><td>Поток</td><td>дубликатов отброшено ${d.duplicatesIgnored} · поздних ${d.lateObservations} · устаревших ответов ${d.staleResponsesIgnored} · пропусков ${d.gaps}</td></tr>`);
    rows.push(`<tr><td>Ресурсы</td><td>${res}</td></tr>`);
    rows.push(`<tr><td>Ошибки</td><td>${d.errors.length ? d.errors.map((e) => `${e.kind}: ${e.message}`).join('<br>') : '0'}</td></tr>`);
  }
  $('#pg-diag').innerHTML = `<table>${rows.join('')}</table>`;
  $('#pg-log').textContent = log.join('\n');
}

// ---------------------------------------------------------------- boot
(async () => {
  buildDev();
  const cap = await TwelveDataSource.available();
  if (!cap.available) {
    unavailable = cap.reason ?? 'нет ключа';
    const msg = $('#pg-unavailable');
    msg.hidden = false;
    msg.querySelector('[data-reason]')!.textContent = unavailable;
    return;
  }
  source = new TwelveDataSource();
  mount(insts[0]);
  setInterval(renderDev, 1000);
  renderDev();
  // test hook for local automated checks: read-only diagnostics via public API
  (window as unknown as { __tidePlayground: unknown }).__tidePlayground = {
    diagnostics: () => insts.map((i) => (i.tide ? i.tide.getDiagnostics() : i.last)),
    snapshot: () => insts[0].tide?.getSnapshot() ?? null,
    api: () => insts[0].tide,
  };
})();
