// Vanilla host integration: no framework, no dataSource, no internals.
// The host fetches real Twelve Data history and prices itself (via the local adapter) and feeds
// the chart through setHistory + pushLiveUpdate. BTC/USD trades 24×7 — the default manual calendar.
import { createTide, type SetRulesResult, type SignalOccurrence, type SignalRule } from '../src/sdk/index';

const SYMBOL = 'BTC/USD';
const out = document.getElementById('out')!;
const status = document.getElementById('status')!;
const print = (label: string, v: unknown) => (out.textContent = `${label}\n${JSON.stringify(v, null, 2)}`);

type Obs = { symbol: string; price: number; time: number };

const tide = createTide(document.getElementById('chart')!, {
  persistence: false,
  instruments: [{ symbol: SYMBOL, name: 'Bitcoin / US Dollar', exchange: 'Crypto', currency: 'USD', timezone: 'UTC', kind: 'crypto' }],
  symbol: SYMBOL,
  interval: '1min',
});
tide.subscribe('pointSelect', (p) => print('pointSelect', p));
tide.subscribe('anchorChange', (p) => print('anchorChange', p));

// ---- Signal Engine: programmatic rules over the real stream (ADR-0013)
const DEFAULT_RULES: SignalRule[] = [{ kind: 'price-move', id: 'btc-move-60s', version: 1, symbol: SYMBOL, windowSec: 60, thresholdPct: 1, direction: 'both' }];
const rulesBox = document.getElementById('rules') as HTMLTextAreaElement;
const signalsOut = document.getElementById('signals')!;
const fired: SignalOccurrence[] = [];
rulesBox.value = JSON.stringify(DEFAULT_RULES, null, 2);
tide.onSignal((o) => {
  fired.push(o);
  signalsOut.textContent = fired
    .slice(-20)
    .reverse()
    .map((x) => `${new Date(x.detectedAt).toLocaleTimeString()}  ${x.symbol}  ${x.rule.id}@v${x.rule.version}  ${x.changePct >= 0 ? '+' : ''}${x.changePct.toFixed(3)} % in ${x.window.seconds} s  (${x.base.price} → ${x.current.price}, observations ${x.window.observations})`)
    .join('\n');
});
const applyRules = (rules: SignalRule[]): SetRulesResult => {
  const res = tide.setRules(rules);
  print('setRules → result', res);
  return res;
};
document.getElementById('setRules')!.onclick = () => {
  try {
    applyRules(JSON.parse(rulesBox.value) as SignalRule[]);
  } catch (e) {
    print('Rules JSON could not be parsed', String(e));
  }
};
document.getElementById('getSignals')!.onclick = () => print('getSignals', tide.getSignals());
document.getElementById('clearRules')!.onclick = () => applyRules([]);
// for agents / the console: the same public SDK calls, structured results
(window as unknown as { tideHarness: unknown }).tideHarness = {
  setRules: (rules: SignalRule[]) => tide.setRules(rules),
  getSignals: () => tide.getSignals(),
  signals: fired,
  diagnostics: () => tide.getDiagnostics(),
};
applyRules(DEFAULT_RULES);

let es: EventSource | null = null;
let last: Obs | null = null;
let holdNext = false;
let held: Obs | null = null;
let received = 0;
let firstBarT = 0;

function deliver(o: Obs): void {
  if (holdNext) {
    // out-of-order with real data: keep this tick back and deliver it after the next one
    holdNext = false;
    held = o;
    return;
  }
  tide.pushLiveUpdate(o);
  last = o;
  if (held) {
    tide.pushLiveUpdate(held);
    const older = held.time < o.time;
    print(
      older
        ? 'an older delayed tick arrived after a newer one: lateObservations +1, close is not rolled back'
        : 'a delayed tick with the same second stamp: arrival order is indistinguishable (Twelve Data stamps are seconds), treated as a normal update',
      tide.getDiagnostics(),
    );
    held = null;
  }
}

(async () => {
  const r = await fetch(`/api/td/time_series?${new URLSearchParams({ symbol: SYMBOL, interval: '1min', outputsize: '240' })}`);
  const body = (await r.json()) as { status?: string; message?: string; reason?: string; values?: { datetime: string; open: string; high: string; low: string; close: string; volume?: string }[] };
  if (!r.ok || body.status === 'error' || !body.values) {
    status.textContent = `No Twelve Data data: ${body.message ?? body.reason ?? r.status}. Put the key in .env.local and restart npm run dev.`;
    return;
  }
  const bars = body.values
    .map((v) => ({ t: Date.parse(`${v.datetime.replace(' ', 'T')}Z`), o: +v.open, h: +v.high, l: +v.low, c: +v.close, v: v.volume ? +v.volume : null }))
    .sort((a, b) => a.t - b.t);
  firstBarT = bars[Math.max(0, bars.length - 30)].t;
  tide.setHistory(bars, { symbol: SYMBOL, interval: '1min' });
  status.textContent = `History: ${bars.length} one-minute Twelve Data bars. Waiting for stream prices…`;

  es = new EventSource(`/api/td/stream?${new URLSearchParams({ symbol: SYMBOL })}`);
  es.onmessage = (ev) => {
    const m = JSON.parse(ev.data) as { type: string; obs?: Obs; state?: string };
    if (m.type === 'price' && m.obs) {
      received++;
      status.textContent = `Twelve Data stream: ${received} prices received, last ${m.obs.price} at ${new Date(m.obs.time).toLocaleTimeString()}`;
      deliver({ symbol: SYMBOL, price: m.obs.price, time: m.obs.time });
    } else if (m.type === 'transport') status.textContent = `Stream: ${m.state}`;
  };
})();

document.getElementById('dup')!.onclick = () => {
  if (!last) return print('no tick has arrived from the stream yet', null);
  tide.pushLiveUpdate(last);
  print('repeat of the last real tick (duplicatesIgnored +1, no bars added)', tide.getDiagnostics());
};
document.getElementById('ooo')!.onclick = () => {
  holdNext = true;
  print('the next real tick will be delayed and delivered after a newer one', null);
};
document.getElementById('anchor')!.onclick = () => firstBarT && tide.setAnchor({ time: firstBarT });
document.getElementById('snap')!.onclick = () => print('snapshot', tide.getSnapshot());
document.getElementById('destroy')!.onclick = () => {
  es?.close();
  es = null;
  tide.destroy();
  print('after destroy()', tide.getDiagnostics());
};
