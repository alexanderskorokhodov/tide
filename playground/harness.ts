// Vanilla integration in ~30 lines: no framework, no dataSource, no internals.
import { createTide } from '../src/sdk/index';

const out = document.getElementById('out')!;
const print = (label: string, v: unknown) => (out.textContent = `${label}\n${JSON.stringify(v, null, 2)}`);

// synthetic minute bars (labelled demo data), 24×7 UTC calendar (default for manual mode)
const start = Date.UTC(2026, 11, 13, 8, 0);
let price = 100;
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
const bars = Array.from({ length: 240 }, (_, i) => {
  const o = price;
  const c = (price = +(o * (1 + rnd() * 0.004)).toFixed(2));
  return { t: start + i * 60_000, o, h: Math.max(o, c) + 0.05, l: Math.min(o, c) - 0.05, c, v: 1000 + Math.round((rnd() + 0.5) * 900) };
});

const tide = createTide(document.getElementById('chart')!, {
  persistence: false,
  instruments: [{ symbol: 'HARNESS', name: 'Demo series', exchange: 'DEMO', currency: 'USD', timezone: 'UTC', kind: 'other', synthetic: true }],
  symbol: 'HARNESS',
  interval: '1min',
});
tide.subscribe('pointSelect', (p) => print('pointSelect', p));
tide.subscribe('anchorChange', (p) => print('anchorChange', p));
tide.setHistory(bars, { symbol: 'HARNESS', interval: '1min' });

let t = bars[bars.length - 1].t + 60_000;
let last = { symbol: 'HARNESS', price, time: t };
document.getElementById('push')!.onclick = () => {
  for (let i = 0; i < 10; i++) {
    t += 6_000;
    price = +(price * (1 + rnd() * 0.002)).toFixed(2);
    last = { symbol: 'HARNESS', price, time: t };
    tide.pushLiveUpdate(last);
  }
  print('diagnostics', tide.getDiagnostics());
};
document.getElementById('dup')!.onclick = () => {
  tide.pushLiveUpdate(last);
  print('diagnostics (duplicatesIgnored должен вырасти, баров — нет)', tide.getDiagnostics());
};
document.getElementById('late')!.onclick = () => {
  // a fresh tick, then one that is older than it inside the same bar: the close must stay at the fresh tick
  const fresh = { symbol: 'HARNESS', price: +(price * 1.001).toFixed(2), time: t + 2_000 };
  tide.pushLiveUpdate(fresh);
  tide.pushLiveUpdate({ symbol: 'HARNESS', price: +(price * 0.97).toFixed(2), time: t + 1_000 });
  t += 2_000;
  price = fresh.price;
  last = fresh;
  print('diagnostics (lateObservations +1, close не откатывается назад)', tide.getDiagnostics());
};
document.getElementById('anchor')!.onclick = () => tide.setAnchor({ time: bars[bars.length - 30].t });
document.getElementById('snap')!.onclick = () => print('snapshot', tide.getSnapshot());
document.getElementById('destroy')!.onclick = () => {
  tide.destroy();
  print('after destroy()', tide.getDiagnostics());
};
