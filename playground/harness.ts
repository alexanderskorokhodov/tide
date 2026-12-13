// Vanilla host integration: no framework, no dataSource, no internals.
// The host fetches real Twelve Data history and prices itself (via the local adapter) and feeds
// the chart through setHistory + pushLiveUpdate. BTC/USD trades 24×7 — the default manual calendar.
import { createTide } from '../src/sdk/index';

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
        ? 'отложенный тик старше по времени доставлен после нового: lateObservations +1, close не откатывается'
        : 'отложенный тик с той же секундной меткой: порядок прихода неразличим (метки Twelve Data — секунды), считается обычным обновлением',
      tide.getDiagnostics(),
    );
    held = null;
  }
}

(async () => {
  const r = await fetch(`/api/td/time_series?${new URLSearchParams({ symbol: SYMBOL, interval: '1min', outputsize: '240' })}`);
  const body = (await r.json()) as { status?: string; message?: string; reason?: string; values?: { datetime: string; open: string; high: string; low: string; close: string; volume?: string }[] };
  if (!r.ok || body.status === 'error' || !body.values) {
    status.textContent = `Нет данных Twelve Data: ${body.message ?? body.reason ?? r.status}. Нужен ключ в .env.local и перезапуск npm run dev.`;
    return;
  }
  const bars = body.values
    .map((v) => ({ t: Date.parse(`${v.datetime.replace(' ', 'T')}Z`), o: +v.open, h: +v.high, l: +v.low, c: +v.close, v: v.volume ? +v.volume : null }))
    .sort((a, b) => a.t - b.t);
  firstBarT = bars[Math.max(0, bars.length - 30)].t;
  tide.setHistory(bars, { symbol: SYMBOL, interval: '1min' });
  status.textContent = `История: ${bars.length} мин. баров Twelve Data. Ожидаю цены из потока…`;

  es = new EventSource(`/api/td/stream?${new URLSearchParams({ symbol: SYMBOL })}`);
  es.onmessage = (ev) => {
    const m = JSON.parse(ev.data) as { type: string; obs?: Obs; state?: string };
    if (m.type === 'price' && m.obs) {
      received++;
      status.textContent = `Поток Twelve Data: получено цен ${received}, последняя ${m.obs.price} в ${new Date(m.obs.time).toLocaleTimeString()}`;
      deliver({ symbol: SYMBOL, price: m.obs.price, time: m.obs.time });
    } else if (m.type === 'transport') status.textContent = `Поток: ${m.state}`;
  };
})();

document.getElementById('dup')!.onclick = () => {
  if (!last) return print('ещё не было ни одного тика из потока', null);
  tide.pushLiveUpdate(last);
  print('повтор последнего реального тика (duplicatesIgnored +1, баров не прибавилось)', tide.getDiagnostics());
};
document.getElementById('ooo')!.onclick = () => {
  holdNext = true;
  print('следующий реальный тик будет задержан и доставлен после более нового', null);
};
document.getElementById('anchor')!.onclick = () => firstBarT && tide.setAnchor({ time: firstBarT });
document.getElementById('snap')!.onclick = () => print('snapshot', tide.getSnapshot());
document.getElementById('destroy')!.onclick = () => {
  es?.close();
  es = null;
  tide.destroy();
  print('after destroy()', tide.getDiagnostics());
};
