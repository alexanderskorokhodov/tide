# Tide

**An embeddable, framework-agnostic financial chart engine built from scratch on Canvas 2D — with research tools that standard charting libraries make awkward: a fixed comparison anchor that never drifts, and event-aligned reaction studies.**

Built for the Twelve Data Charting Hackathon. The original task brief is preserved in [docs/BRIEF.md](docs/BRIEF.md).

- No charting libraries (no Chart.js, Lightweight Charts, uPlot, ECharts, D3). Rendering, scales, ticks, gestures and data merging are our own code.
- No frontend framework. TypeScript, one runtime dependency group (self-hosted fonts), Vite for the build.
- Real market data only: historical bars from the Twelve Data REST API and live prices from the Twelve Data WebSocket, both through a small server-side adapter that keeps the API key off the client.

---

## What it does

### Core chart mechanics
- **History + live updates.** REST history, then live prices (~1/s per symbol) bridged from one shared upstream WebSocket to the browser via Server-Sent Events. The forming candle is built from live prices and reconciled against REST bars.
- **Predictable merge rules.** Duplicate, out-of-order and late updates are handled by an explicit `SeriesStore` merge policy ([ADR-0006](docs/architecture/adr/0006-series-store-merge-policy.md)); reconnects re-sync without gaps or double counting.
- **Scaling, pan & zoom, crosshair, hover inspection, timeframe switching** (1min … 1week), mouse, wheel, touch/pinch and full keyboard control.
- **Overview & Detail** navigator for long histories.
- **Indicators** computed incrementally on the live series: SMA, EMA and Bollinger Bands as overlays; RSI and MACD in a separate pane.
- **Session-aware time axis.** Exchange calendars (NYSE holidays, 24×7 crypto) so weekends and closed sessions do not appear as flat gaps.
- **Clean lifecycle.** `destroy()` releases every listener, timer, `requestAnimationFrame`, observer, request and stream subscription (tracked by a `ResourceTracker`).

### Beyond standard tools
1. **Fixed Anchor Compare.** Compare instruments as % change from an explicit base bar you choose (click or `A`). Pan, zoom and resize never silently re-base the comparison, unlike “first visible bar” normalization in common tools. Switching timeframe keeps the base only when it is representable; otherwise Tide explains why and offers to go back ([ADR-0004](docs/architecture/adr/0004-fixed-anchor-semantics.md)).
2. **Event Compare (earnings and corporate events).** Step through events (`E`, `[`/`]`), open an event card with session alignment (BMO/AMC → day −1/0), and compare the price reaction across previous events in a −10…+20 session window ([ADR-0005](docs/architecture/adr/0005-event-clock-and-alignment.md)).
3. **Research Continuity.** Instrument, interval, view (stored in time keys, not pixels), anchor, comparisons and open panels survive a reload via a versioned, corruption-tolerant snapshot ([ADR-0007](docs/architecture/adr/0007-research-snapshot-and-persistence.md)).
4. **Signal Engine.** Programmatic price-move rules evaluated over the live stream, exposed through `setRules` / `onSignal` ([ADR-0013](docs/architecture/adr/0013-signal-engine.md)).

Also: instrument search, light/dark theme following `prefers-color-scheme`, English and Russian UI ([ADR-0016](docs/architecture/adr/0016-ui-localization.md)), semantic data status instead of raw transport noise ([ADR-0017](docs/architecture/adr/0017-semantic-data-status-and-progressive-disclosure.md)).

---

## Quick start

Requirements: **Node.js ≥ 22.18** (developed on 25.x) and a Twelve Data API key.

```bash
git clone https://github.com/alexanderskorokhodov/tide.git
cd tide
npm ci
cp .env.example .env.local          # then set TWELVE_DATA_API_KEY=... (file is git-ignored)
npm run dev                          # http://127.0.0.1:5173/
```

Pages:

| URL | What |
| --- | --- |
| `/` | The product: chart for AAPL, MSFT, SPY, BTC/USD |
| `/?dev` | Engineering mode: diagnostics, quota, second instance, `destroy()` check |
| `/harness.html` | Plain-JS integration: the host fetches data itself and feeds `setHistory` + `pushLiveUpdate` |

Without a key the page loads and explains how to add one; every `/api/td/*` route answers `503`.

### Production build and server

```bash
npm run build                                   # typecheck + vite build to dist/ + bundle secret check
TWELVE_DATA_API_KEY=... PORT=8080 npm start     # serves dist/ and /api/td/* on one origin
```

`npm start` runs [`server/production.mjs`](server/production.mjs): plain Node, no extra dependencies. It serves the static build and mounts the same Twelve Data adapter used in development (REST proxy with cache and credit-aware queue, SSE stream, `/healthz`). TLS is terminated by the hosting platform. See [Deployment](#deployment).

---

## SDK integration

The public entry point is `src/sdk/index.ts`. Everything else is internal.

**Automatic data** (Tide talks to the `/api/td/*` adapter on the same origin):

```ts
import { createTide, TwelveDataSource } from './src/sdk/index';
import './src/sdk/tide.css';

const tide = createTide(document.getElementById('chart')!, {
  dataSource: new TwelveDataSource(),
  symbol: 'AAPL',
  interval: '1day',
  persistence: { key: 'my-app:chart-1' },   // or false
  theme: 'auto',
});

tide.subscribe('anchorChange', (a) => console.log('anchor', a));
tide.setSeries({ symbol: 'BTC/USD', interval: '1min' });
// later
tide.destroy();
```

**Manual data** (the host owns the feed — any source, any transport):

```ts
const tide = createTide(el, {
  persistence: false,
  instruments: [{ symbol: 'BTC/USD', name: 'Bitcoin / US Dollar', exchange: 'Crypto', currency: 'USD', timezone: 'UTC', kind: 'crypto' }],
  symbol: 'BTC/USD',
  interval: '1min',
});

tide.setHistory(bars);                                             // [{ time, open, high, low, close, volume? }]
socket.onmessage = (m) => tide.pushLiveUpdate({ symbol: 'BTC/USD', price: m.price, time: m.time });
new ResizeObserver(() => tide.resize()).observe(el);
```

Main API: `setSeries`, `setHistory`, `pushLiveUpdate`, `resize`, `subscribe`, `setRules` / `onSignal` / `getSignals`, `getDiagnostics`, `destroy`. Types are in [`src/sdk/types.ts`](src/sdk/types.ts). A working example is [`playground/harness.ts`](playground/harness.ts).

---

## Architecture

A modular monolith with explicit bounded contexts and ports & adapters ([docs/architecture](docs/architecture/README.md), ADR-0001…0017).

```
playground/ ──► src/sdk/index.ts   createTide: facade and composition root
                     │
   core/ (pure TS, no DOM, no Date.now, no Intl)   time & calendars, scales, ticks, SeriesStore merge,
                                                   normalization, events, signals, snapshot
   view/            render model: axes, ticks, formatter contracts
   render/          Canvas 2D renderer (layered), event chart, overview
   data/            DataSource port + Twelve Data implementation
   interaction/     pointer / wheel / pinch / keyboard gestures
   persistence/     versioned snapshot storage
   platform/        Intl-backed zone rules and formatting (adapters)
server/             Twelve Data adapter (Node): REST proxy + cache + credit limiter, SSE bridge to one WebSocket
```

Key decisions:
- **Core is portable.** Time math, scales, merge rules and research formulas live in DOM-free, side-effect-free TypeScript checked by a separate ES-only `tsconfig.domain.json`. Porting to Flutter/Dart means translating plain functions, not untangling the DOM ([ADR-0002](docs/architecture/adr/0002-ports-and-adapters-sdk-composition-root.md), [ADR-0003](docs/architecture/adr/0003-explicit-time-model-and-calendar.md)).
- **Rendering is an adapter** ([ADR-0010](docs/architecture/adr/0010-rendering-as-adapter.md), [ADR-0014](docs/architecture/adr/0014-render-layers-update-classifier-data-runtime.md)): an update classifier decides whether a tick repaints only the last candle layer or the whole scene.
- **Boundaries are enforced, not documented only.** `npm run test:architecture` builds the import graph with the TypeScript compiler API and checks it against [`docs/architecture/boundaries.json`](docs/architecture/boundaries.json), with negative fixtures that must fail ([ADR-0008](docs/architecture/adr/0008-architecture-fitness-functions.md)).
- **Key stays server-side.** The browser only calls `/api/td/*`; a post-build check fails the build if the bundle contains server code, the provider host or the key variable name.

---

## Product decisions

- **Focused, not broad.** Candles/line, a small set of classic indicators, compare and events — built to be correct under live data rather than to cover every tool. What we left out is listed under Known limitations.
- **A comparison base is a user decision.** Tools that re-normalize on the first visible bar change the numbers when you pan. Analysts compare “since the event” or “since the earnings call”, so the anchor is explicit, persistent and visible.
- **Events are aligned to sessions, not to calendar days.** A report published after the close reacts on the next session; Tide aligns BMO/AMC events accordingly and states the uncertainty when the provider gives no time.
- **No fake data.** Demo/fixture mode was removed ([ADR-0011](docs/architecture/adr/0011-remove-fixture-mode.md)); failure scenarios are covered by unit tests instead of a mock UI.
- **Engineering metrics stay out of the product UI.** FPS, credits and transport states live in `/?dev`, `/bench.html` and [docs/engineering-report.md](docs/engineering-report.md).

---

## Testing

```bash
npm run typecheck          # tsc for the project + ES-only domain project (no DOM / Node types)
npm test                   # vitest unit, golden-vector and architecture tests
npm run test:tz            # the same suite under TZ=Asia/Tokyo and TZ=America/Los_Angeles
npm run test:architecture  # import-graph fitness functions (ADR-0008)
npm run build              # typecheck + build + bundle secret check
npm run check              # all of the above in sequence
```

Golden vectors for time, calendars, anchors and events are in [`docs/architecture/golden/`](docs/architecture/golden/).

`tests/reliability-*.test.ts` run the real chart in Node (small fake DOM, stub data source, no network) through: switching symbols mid-load, late answers, reconnects, corrupted snapshots, two instances, 25 create/destroy cycles. Engine timings are in [docs/engineering-report.md](docs/engineering-report.md).

---

## Deployment

One public HTTPS URL, one Node process, the API key as a platform secret.

**Render (Docker, Blueprint in [`render.yaml`](render.yaml)):**
1. Render dashboard → New → Blueprint → select this repository.
2. Set the secret `TWELVE_DATA_API_KEY` when prompted.
3. Deploy. The service is served at `https://<service>.onrender.com`; health check `/healthz`.

**Any Docker host:**

```bash
docker build -t tide .
docker run -p 8080:8080 -e TWELVE_DATA_API_KEY=... tide
```

Put an HTTPS reverse proxy in front. The `/api/td/stream` endpoint is Server-Sent Events: the server disables proxy buffering (`X-Accel-Buffering: no`) and sends a keep-alive comment every 20 s.

---

## Known limitations

- A Twelve Data key is required; there is no offline/demo mode.
- The WebSocket delivers prices, not OHLC: live candles are provisional until reconciled with REST. Tick timestamps have 1-second resolution.
- US equities do not stream on weekends; live streaming was verified on BTC/USD.
- Exchange sessions are modelled for US exchanges and crypto. Search lists other venues (LSE, XETR, MTA…) and FX (24/5) as unavailable.
- The NYSE holiday list covers 2020–2027.
- Price return only: no dividends/total return, no FX conversion.
- Event data depends on the plan: earnings history is limited to recent quarters; some event types were available only for AAPL on the key used in development. Consensus and ratings are today's snapshot, not as of the event date. “Similar events” describe a small past sample and are not a forecast.
- The upstream WebSocket is shared per server process; the server is stateful and intended to run as a single instance.
- No drawing tools or log scale. Keyboard and `aria-live` support exist; no full screen-reader audit was done.

More detail: [PROTOTYPE.md](PROTOTYPE.md) (in Russian), [docs/architecture/06-gap-analysis.md](docs/architecture/06-gap-analysis.md).

## License

No license has been granted yet; all rights reserved by the author.
