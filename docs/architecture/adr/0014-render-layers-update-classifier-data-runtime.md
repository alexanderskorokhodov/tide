# ADR-0014 · Render layers, update classifier, history runtime, renderer contract

- Status: **Proposed** · 2026-12-13
- Requirement: contract `market-chart-addon-v0.1` §4 (renderer layers, no idle loop), §9 (generation, cancellation, lazy loading), §10 (bar identity, late / duplicate rules), §16 GO/NO-GO (pure classifier outcomes, layer invalidation, bounded cache + SWR, Worker/WebGL only after profiling, Go/WASM not required, no fabricated OHLC/volume, read-only analytics for agents)
- Refines: ADR-0006 (merge policy → pure classifier), ADR-0009 (generation guard → cancellation + loader), ADR-0010 (per-layer invalidation → four logical layers + replaceable renderer). Compatible with ADR-0012 §3.1 S0 (cached head, `cached` data status; its steps 1–2 — primary painted first, compares settled in the background under the same generation via `settleCompares` — reuse this runtime's cache hits and continuity check); ADR-0012 owns the persistent head cache and the load planner, this ADR owns the in-memory history runtime.

## Decision

### 1. Four logical layers, independent invalidation, no idle loop
- `src/view/renderer.ts` (render-model, pure): `LayerId = series | indicators | scales | crosshair`; invalidation **causes** map to layers:
  `surface / viewport / data → all`, `tail → series + indicators + scales`, `style → series`, `annotations → indicators`, `pointer → crosshair`.
- `LayerInvalidator` collects causes between frames; `flush()` renders only `take()`n layers. Nothing is drawn unless a cause was marked; there is no rAF loop (one frame is scheduled per batch of causes).
- A `tail` frame (forming bar changed in place, geometry key unchanged) repaints only the last-bar column of the series layer (`tailDamage`). If the geometry key (`geometryKey`: size, DPR, visible range, price scale, mode) changes, the frame escalates to `viewport` (full repaint).
- `chartRenderer.ts` keeps its draw code; `drawChart` is split into `drawSeriesLayer` / `drawIndicatorsLayer` / `drawScalesLayer` (same pixels, composed in that order), crosshair stays in `drawCrosshair`.

### 2. Pure market-update classifier
- `src/core/updateClassifier.ts` (domain/market-data, no I/O, no clock): `classifyObservation` / `classifyBar → { outcome, reason, t, index }`, outcomes **append · replace · duplicate · late · reconcile · reject**.
- Rules: official bars are immutable for ticks (a tick into an official bucket → `late`/`stale-official`, reconcile requested from the source); official correction of an official bar → `replace (official-correction)`; provisional bar for an unknown older bucket → `reconcile (unknown-bucket)` — never inserted; same-timestamp tie-break is an explicit `OrderingPolicy` (default `last-arrival-wins`). Sources with coarse timestamps (Twelve Data stream: whole-minute stamps, ~1 price/s) re-use one stamp for many prices, so under `last-arrival-wins` a seen (time, price) that would change the forming close is a new observation, not a duplicate (`movesCloseWithinStamp`, found by the Signal Engine session on the live stream; GV-UC-04).
- `SeriesStore` delegates to the classifier and counts outcomes (`getDiagnostics().updates`). Golden vectors: `golden/update-classifier.json` (GV-UC-01…04).

### 3. History runtime: bounded cache, lazy history, SWR, cancellation, generations
- `src/application/runtime/historyCache.ts`: LRU of **official** bars only, bounded by series (16), bars per series (20 000) and total bars (200 000); trimming clears `earliestReached`; per-interval freshness (30 s … 1 h).
- `src/application/runtime/historyLoader.ts`: request coalescing by key, consumer-counted abort (a shared request is aborted only when its last consumer leaves), concurrency limit 4.
- `src/sdk/dataRuntime.ts`: one runtime per `DataSource` instance (WeakMap) — the SDK still knows no URL, vendor or key.
- `loadSeries`: stash the outgoing series → new generation (aborts the previous `AbortController`) → cache hit paints immediately with data status `cached` (stale) or `history` (fresh, no fetch) → network page must be **continuous** with the cached tail, otherwise the cache is dropped → `cache.put`. Network error with a cache → status stays `cached` + warning + retry. Lazy history: prefetch when fewer than `max(40, min(PAGE, visibleBars))` bars remain to the left.
- Opt-out: `createTide(..., { historyCache: false })`.

### 4. Replaceable renderer contract
- `ChartRenderer<Frame> { capabilities, resize(w, h, dpr), render(frame, invalidation) → LayerRenderStats, dispose() }`; `RendererCapabilities { id, offThread, gpu, surfaces, partialTail }`.
- `RendererRegistration { id, requires, adopted, create }`; `selectRenderer(regs, probe, preference)` — `auto` picks only **adopted** renderers (adoption requires a measured win, §5). Worker/OffscreenCanvas, WebGL and platform adapters (Flutter `CustomPainter`) register under the same contract when they exist; the frame they receive is the same render-model.
- Adapter today: `Canvas2DChartRenderer` (`src/render/canvas2dRenderer.ts`, one canvas per layer, `adopted: true`).

### 5. Measure first; Worker / WebGL / Go WASM: NO-GO for v0.1
Stand: `playground/bench.html` as of the measurement (public SDK only; the file has since grown into the Engineering Report stand), frozen production build, Chromium 156 (Claude in-app browser), macOS, DPR 2, 960×480, 60 frames per scenario, main-thread CPU time of the frame callback. Results: `perf/2026-12-13-canvas2d-baseline.json`, `perf/2026-12-13-canvas2d-layered.json`.

| frame ms p50 / p95 | 1.5k bars | 10k bars | 50k bars |
| --- | --- | --- | --- |
| pan, default window — before → after | 0.1/0.4 → 0.1/0.3 | 0.1/0.9 → 0.2/0.4 | 0.2/0.5 → 0.2/0.4 |
| pan, wide window — before → after | 0.6/0.8 → 0.7/1.0 | 0.7/0.9 → 0.6/0.7 | 0.8/1.0 → 0.7/1.0 |
| hover crosshair (after: crosshair layer only) | 0/0.1 | 0/0.1 | 0/0.1 |
| live tick, after (partial tail frames / 60) | 0.3/0.5 (39) | 0.2/0.3 (54) | 0.3/0.5 (59) |
| renders in 3 s idle window, after (base + crosshair) | 0 + 0 | 1 + 1 ¹ | 1 + 1 ¹ |

¹ One deferred frame left over from the preceding interaction, not a loop: on the dev stand (real rAF, 50k bars, ticks + zoom + pan burst) exactly one frame follows the burst and **0 frames** in the next 8 s. The baseline had the same 1 + 1 (plus 89 crosshair frames caused by real mouse movement over the pane, which the layered bench now counts as `trustedInput`).

Worst p95 ≈ 1–1.6 ms against a 16.7 ms frame budget. Moving drawing off-thread or to the GPU cannot win more than that 1–2 ms of main-thread CPU, while it adds transfer/serialization, a second code path and failure modes. Go WASM adds a runtime of several MB for arithmetic that already takes < 1 ms. Therefore none is adopted; the contract keeps the slot open.
**Revisit when** p95 frame > 8 ms on the reference stand, or long tasks > 50 ms during interaction, or a target device (low-end Android, 4K/DPR 3) measured below 60 fps — and the alternative is measured with the same bench.

### 6. Read-only analytics for external apps and AI agents
- `tide.getAnalytics(): TideAnalytics` — schema `tide.analytics` v1, deep-frozen snapshot: units, per-series provenance / time precision, coverage (gaps, provisional bars, last official), viewport, range summary (OHLC, return, volume — `null` when unknown), comparison (pct change, spread in p.p., value at exact timestamps only), event trajectories / reaction summaries.
- Computed by existing research formulas (R-14 stays: no formula outside research); no setters, no network, no vendor fields.

### 7. No fabricated observations
Gaps are reported (`findGaps`, coverage, hatch on the chart), never filled: no synthetic OHLC, no forward-filled close, volume `null` = unknown (drawn as a stub, excluded from sums with a counter). Enforced by `tests/updateClassifier.test.ts` ("never fabricates observations") and the classifier never inserting a bar for an unknown bucket.

## Alternatives
- **One canvas, dirty rects only** — fewer surfaces, but crosshair moves would repaint candles; rejected: hover is the most frequent frame.
- **Retained scene graph / WebGL now** — no measured need (§5).
- **Classifier inside `SeriesStore`** (as before) — not golden-testable without a store; rejected.
- **Cache in `localStorage` / IndexedDB here** — that is ADR-0012 S0's `HeadCache`; this runtime stays in memory and bounded.

## Cost
- 4 canvases ≈ 22–24 MB of backing store at DPR 2, 960×480 (was 2). Accepted for v0.1; a single-surface renderer can register under the same contract if memory becomes the constraint.
- `tide.ts` gains layer wiring and the cache path (shared file, several sessions).

## Failure criteria
- Recurring frames at rest: more than one frame in a 3 s idle window (bench `idle3s`), or any frame in a later window.
- A pointer move repaints a layer other than `crosshair` (bench `hover` → `baseRenders > 0`).
- A tick into an official bar changes that bar, or a bar appears for an unknown bucket (GV-UC-*).
- A stale-generation response merged, or a cached tail labelled `forming`/`live` (ADR-0009 / ADR-0012).
- Cache exceeds its limits (`getDiagnostics().history`).
- A renderer selected by `auto` without `adopted: true`.

## Limitations of the measurement
One device, one run; hidden pane (MessageChannel scheduler instead of throttled rAF); CPU only — GPU raster/composite not measured; `performance.now()` resolution 0.1 ms, so sub-0.1 ms differences (partial tail vs full repaint) are within noise.
