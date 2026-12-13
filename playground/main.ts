/**
 * Playground = a host application. It uses Tide ONLY through the public SDK entry
 * (createTide + exported data sources). The product page shows only the chart; engineering
 * tools (dev panel, harness, engineering report, quota usage) appear only with `?dev`.
 */
import { createTide, detectLocale, TwelveDataSource, type Tide, type TideDiagnostics, type DataSource, type TideEventName } from '../src/sdk/index';

// ---------------------------------------------------------------- language (ADR-0016)
// Tide picks its language itself (locale 'auto'); the host page matches it for its own few texts.
// `?locale=ru|en|…` forces a locale for both, for testing.
const LOCALE = new URLSearchParams(location.search).get('locale') ?? 'auto';
const PAGE_TEXT: Record<string, Record<string, string>> = {
  en: {
    subtitle: 'Market analysis',
    chart: 'Chart',
    noSourceTitle: 'Data source not connected',
    noSourceText: 'Quotes are unavailable right now. Please try again later.',
    second: 'Second independent instance (own storage key; shared data source)',
  },
  ru: {
    subtitle: 'Анализ рынка',
    chart: 'График',
    noSourceTitle: 'Источник данных не подключён',
    noSourceText: 'Котировки сейчас недоступны. Попробуйте открыть страницу позже.',
    second: 'Второй независимый экземпляр (свой storage key; общий data source)',
  },
};
{
  const { language, formatLocale } = detectLocale(LOCALE);
  const text = PAGE_TEXT[language] ?? PAGE_TEXT.en;
  document.documentElement.lang = formatLocale;
  document.querySelectorAll<HTMLElement>('[data-i18n]').forEach((e) => (e.textContent = text[e.dataset.i18n!] ?? e.textContent));
  document.querySelectorAll<HTMLElement>('[data-i18n-label]').forEach((e) => e.setAttribute('aria-label', text[e.dataset.i18nLabel!] ?? ''));
}

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const ENGINEERING = new URLSearchParams(location.search).has('dev') || sessionStorage.getItem('tide-pg:eng') === '1';
if (ENGINEERING) {
  sessionStorage.setItem('tide-pg:eng', '1');
  $('#pg-eng').hidden = false;
  document.querySelectorAll<HTMLElement>('.pg-eng-only').forEach((e) => (e.hidden = false));
}
/** Original Twelve Data logos from their brand assets (playground/brand/README.md), never redrawn. */
const LOGO_URL = './brand/twelvedata-logo.svg';
const LOGO_URL_ON_DARK = './brand/twelvedata-logo-on-dark.svg';
async function present(url: string): Promise<string | undefined> {
  try {
    const r = await fetch(url, { method: 'HEAD' });
    return r.ok && (r.headers.get('content-type') ?? '').includes('image') ? url : undefined;
  } catch {
    return undefined;
  }
}
async function brandLogo(): Promise<{ logoUrl?: string; logoUrlOnDark?: string }> {
  const [logoUrl, logoUrlOnDark] = await Promise.all([present(LOGO_URL), present(LOGO_URL_ON_DARK)]);
  return logoUrl ? { logoUrl, logoUrlOnDark } : {};
}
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
    locale: LOCALE,
    // Developer Diagnostics Mode only in the engineering view (/?dev); the product shows none of it
    diagnostics: ENGINEERING,
  });
  const events: TideEventName[] = [
    'ready',
    'status',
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
if (ENGINEERING && sessionStorage.getItem('tide-pg:dev') === '1') {
  dev.hidden = false;
  devToggle.setAttribute('aria-expanded', 'true');
}

function buildDev(): void {
  dev.innerHTML = `
    <h3>Page / instances</h3>
    <div>
      <button data-cmd="reload">Reload</button>
      Resize: <button data-cmd="w-full">Full</button><button data-cmd="w-768">768</button><button data-cmd="w-375">375</button>
    </div>
    <div>
      <button data-cmd="spawn2">+ 2nd instance</button><button data-cmd="destroy2">Destroy 2nd</button>
      <button data-cmd="destroy1">Destroy main</button><button data-cmd="mount1">Mount main</button>
    </div>
    <div>
      <button data-cmd="clear">Clear saved state</button><button data-cmd="corrupt">Corrupt saved state + reload</button>
      <button data-cmd="exit-eng">Leave engineering mode</button>
    </div>
    <h3>Twelve Data quota (from response headers)</h3>
    <div id="pg-quota" class="pg-muted">—</div>
    <h3>Diagnostics</h3>
    <div id="pg-diag"></div>
    <h3>SDK events</h3>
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
    case 'exit-eng':
      sessionStorage.removeItem('tide-pg:eng');
      sessionStorage.removeItem('tide-pg:dev');
      location.href = location.pathname;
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
  rows.push(`<tr><td>Source</td><td>Twelve Data · local adapter /api/td</td></tr>`);
  for (const inst of insts) {
    const d = inst.tide ? inst.tide.getDiagnostics() : inst.last;
    if (!d) continue;
    const res = Object.entries(d.resources)
      .map(([k, v]) => `${k}:${v}`)
      .join(' ');
    const zero = Object.values(d.resources).every((v) => v === 0);
    rows.push(`<tr><td colspan="2"><strong>Instance ${inst.name} #${d.instanceId}</strong> ${d.destroyed ? `<span class="${zero ? 'pg-ok' : 'pg-bad'}">destroyed · resources ${zero ? '0 ✓' : 'NOT released'}</span>` : ''}</td></tr>`);
    rows.push(`<tr><td>Series</td><td>${d.symbol} ${d.interval} · bars ${d.bars}${Object.keys(d.compareBars).length ? ` · compare ${JSON.stringify(d.compareBars)}` : ''} · daily for events ${d.eventDailyBars}</td></tr>`);
    rows.push(`<tr><td>State</td><td>${d.transport} / ${d.dataState} · last update ${fmtT(d.lastUpdateAt)}</td></tr>`);
    rows.push(`<tr><td>Instance subscriptions</td><td>${d.instanceSubscriptions}</td></tr>`);
    rows.push(`<tr><td>Renders</td><td>base ${d.renders} · overlay ${d.overlayRenders}</td></tr>`);
    rows.push(`<tr><td>Local state</td><td>${d.stateBytes} B · writes ${d.stateWrites}</td></tr>`);
    rows.push(`<tr><td>Stream</td><td>duplicates dropped ${d.duplicatesIgnored} · late ${d.lateObservations} · stale responses ${d.staleResponsesIgnored} · gaps ${d.gaps}</td></tr>`);
    rows.push(`<tr><td>Resources</td><td>${res}</td></tr>`);
    rows.push(`<tr><td>Errors</td><td>${d.errors.length ? d.errors.map((e) => `${e.kind}: ${e.message}`).join('<br>') : '0'}</td></tr>`);
  }
  $('#pg-diag').innerHTML = `<table>${rows.join('')}</table>`;
  $('#pg-log').textContent = log.join('\n');
  void renderQuota();
}

interface QuotaUsage {
  creditsPerMinute: number | null;
  learnedFrom: string;
  last: { used: number; left: number; at: number } | null;
  queued: { interactive: number; background: number };
  upstreamCalls: number;
  cacheHits: number;
  coalesced: number;
  rateLimited: number;
  planRestricted: { endpoint: string; message: string; at: number }[];
}
const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
/**
 * Account-manager view: quota as seen in the headers of calls Tide made anyway (/api/td/usage costs
 * no credit). An upgrade is suggested only for a CONFIRMED plan restriction, and only here.
 */
async function renderQuota(): Promise<void> {
  const box = document.getElementById('pg-quota');
  if (!box) return;
  const u = (await fetch('/api/td/usage').then((r) => (r.ok ? r.json() : null)).catch(() => null)) as QuotaUsage | null;
  if (!u) return;
  const plan = u.planRestricted[0];
  box.innerHTML = `<table>
    <tr><td>Limit/min</td><td>${u.creditsPerMinute ?? '—'} (${u.learnedFrom})</td></tr>
    <tr><td>Last response</td><td>${u.last ? `used ${u.last.used} · left ${u.last.left} · ${new Date(u.last.at).toLocaleTimeString()}` : '—'}</td></tr>
    <tr><td>Queue</td><td>interactive ${u.queued.interactive} · background ${u.queued.background}</td></tr>
    <tr><td>Calls</td><td>upstream ${u.upstreamCalls} · cache ${u.cacheHits} · coalesced ${u.coalesced} · deferred by quota ${u.rateLimited}</td></tr>
    ${plan ? `<tr><td>Plan</td><td class="pg-bad">${esc(plan.endpoint)}: limited by the plan. For the account owner: this dataset needs a plan that includes it (twelvedata.com/pricing-business).</td></tr>` : ''}
  </table>`;
}

// ---------------------------------------------------------------- boot
(async () => {
  buildDev();
  const [cap, logo] = await Promise.all([TwelveDataSource.available(), brandLogo()]);
  if (!cap.available) {
    unavailable = cap.reason ?? 'no API key';
    const msg = $('#pg-unavailable');
    msg.hidden = false;
    msg.querySelector('[data-reason]')!.textContent = unavailable;
    return;
  }
  source = new TwelveDataSource(logo);
  mount(insts[0]);
  setInterval(renderDev, 2000);
  renderDev();
  // test hook for local automated checks: read-only diagnostics via public API
  (window as unknown as { __tidePlayground: unknown }).__tidePlayground = {
    diagnostics: () => insts.map((i) => (i.tide ? i.tide.getDiagnostics() : i.last)),
    snapshot: () => insts[0].tide?.getSnapshot() ?? null,
    api: () => insts[0].tide,
  };
})();
