# ADR-0012 · Loading Engine: minimal Time-to-First-Show inside the Twelve Data budget

- Status: **Proposed** · 2026-12-13 · design-only (no code changed by this ADR)
- Extends: ADR-0009 (data runtime, generations), ADR-0006 (merge policy), ADR-0002 (Twelve Data ACL on loopback), ADR-0011 (Twelve Data is the only source)
- Requirement: spec §6 (lazy history), §11 (Twelve Data mode), §16 (no stale responses); owner request 2026-12-13: "superfast light downloader, minimal first-to-show time, split loading, within Twelve Data"

Claim labels as in the package README: **DOCUMENTED** (from a source), **OBSERVED** (read in the current code), **PROPOSED** (this design).

## 1. Metric

| Metric | Start | End | Notes |
|---|---|---|---|
| **TTFS** — time to first show | `createTide()` called | first composited frame with ≥ 1 real candle in the plot | candles from the local cache count, but must be labelled `cached` |
| **TTFF** — time to first fresh | `createTide()` called | first frame whose last candle is confirmed by Twelve Data in this session | the honest "data is current" moment |
| **TTI-switch** | `setSeries` / `setTimeframe` | first frame of the new series | same as TTFS but on a running instance |

Measured with `performance.mark('tide:create' | 'tide:first-show' | 'tide:first-fresh')` and exposed in `diagnostics().timing`. Targets (PROPOSED, to be OBSERVED after implementation):

| Situation | TTFS target | How |
|---|---|---|
| Browser warm (series seen before) | ≤ 1 frame after DOM mount (~16 ms) | S0 synchronous head from `localStorage` |
| Server warm (dev server cached it) | ≤ 100 ms | S1 served from server segment cache, 0 credits |
| Cold | Twelve Data latency + ≤ 50 ms | S1 in lane P0, never queued behind anything |
| Minute budget exhausted | never a blank chart if any cache exists | stale head + `delayed` status, P0 gets the next credit |

## 2. What slows the first show today (OBSERVED)

1. `loadSeries` awaits `Promise.all([primary, ...compares])` before merging anything (`src/sdk/tide.ts`, `loadSeries`): TTFS = the **slowest** of N requests, and each extra series costs one more slot in an 8/min queue.
2. A restored `range` viewport awaits `ensureCovered` (more pages) before the first `setRangeView`; the anchor awaits `ensureAnchorCovered`. Extra round trips sit before the first frame.
3. The server queue (`server/twelveDataAdapter.ts`, `slot()`) is **one FIFO counting calls, not credits**. `/earnings` costs **20 credits per symbol** (DOCUMENTED, Twelve Data earnings docs) but is counted as 1; an events load or a 5000-bar daily page can sit ahead of the primary series.
4. Caches are memory-only with fixed TTL (30 s intraday, 5 min daily). A dev-server restart or a page reload after 30 s is a full cold start; on a weekend, an unchanged daily series still spends credits.
5. `PAGE = 400` for every request. Twelve Data bills `time_series` **1 credit per symbol regardless of `outputsize` (max 5000)** (DOCUMENTED), so left-paging in pages of 400 spends up to 12× more credits than necessary.

## 3. Decision

### 3.1 Split by stage: show first, complete later

The first frame needs **only the visible window of the primary series**. Everything else is progressive and never blocks it.

| Stage | Content | Source | Blocks first show? |
|---|---|---|---|
| **S0 · Instant head** | last ≈ `visibleBars + overscan` bars of the primary series | browser `HeadCache` (`localStorage`, read **synchronously** in the constructor) | it *is* the first show when warm |
| **S1 · Viewport slice** | primary, `outputsize = clamp(visibleBars × 1.5 + 20, 60, 500)` | server segment cache → Twelve Data, lane **P0** | it *is* the first show when cold |
| **S2 · Tail revalidate** | only bars after the last *final* cached bar (`start_date = lastFinal`) | lane P0/P1, small `outputsize` | no |
| **S3 · Compare** | all compare symbols **in one batch call** (`symbol=MSFT,SPY`) | lane P1 | no — compare lines fade in |
| **S4 · Coverage** | restored range, anchor, left backfill | lane P2, pages of **5000** bars | no — anchor shows "loading base" |
| **S5 · Events** | `/earnings` + daily bars for alignment | lane P3, **only when Events is enabled** | no |
| **S6 · Idle prefetch** | neighbour timeframe of the same symbol, next page left | lane P4, only when the minute has spare credits | no |

Rules:
- `ready` is emitted after S0 **or** S1, whichever paints first; data status says which (`cached` / `history` / `forming`).
- Each stage merges into the `SeriesStore` through the existing merge policy (ADR-0006). Prepend never moves the viewport (INV-CH-4); a tail update replaces the provisional bar.
- Every stage carries the generation of ADR-0009; a symbol/interval switch aborts S1–S6 of the old generation in one call.

### 3.2 Split by segment: immutable body, mutable tail

A series is stored as **segments** keyed `(symbol, interval, fromKey, toKey)`:
- **Body** — bars whose close instant ≤ last confirmed close. Final, never re-downloaded, cached without TTL (browser IndexedDB, server disk).
- **Tail** — the forming bar and anything after the last final bar. The only part that is ever revalidated.

So a warm reload costs **one small delta call** (or zero, see 3.4) instead of re-downloading 400 bars.

### 3.3 Split by priority: credit lanes on the server

The server `CreditGovernor` replaces the FIFO `slot()`:

| Lane | Work | Preemption |
|---|---|---|
| **P0** | visible primary (S1), tail of the visible primary (S2) | jumps the queue; **2 credits/min reserved** for it |
| **P1** | compare batch (S3) | waits only for P0 |
| **P2** | coverage / anchor / left pan (S4) | — |
| **P3** | events (S5): earnings = 20 credits | runs only when a full minute budget is available; daily cap guard |
| **P4** | speculative prefetch (S6) | only spare credits, cancelled on any P0 arrival, never after 80 % of the daily cap |

- The governor counts **credits** with per-endpoint weights (`time_series` = 1 × symbols, `earnings` = 20 × symbols), not calls, and resynchronises from the `api-credits-used` / `api-credits-left` response headers Twelve Data returns on every call (DOCUMENTED).
- The minute window is aligned to Twelve Data's own reset (quota restored at the start of each minute — DOCUMENTED), not a rolling window, so the governor never waits longer than the provider does.
- The browser passes the lane as `?lane=p0…p4`; the server clamps it (a browser cannot raise P4 work to P0 for a non-visible series — the lane is advisory, the governor's own rules win).
- Identical upstream requests are still coalesced (in-flight map, as today). Different P1 symbols in the same minute are **merged into one batch call** before dispatch.

### 3.4 Calendar-aware freshness instead of fixed TTL

Tail freshness comes from the session calendar (ADR-0003), already available on the server side via `src/data/calendars.ts` data:
- Market **closed** (weekend, holiday, after close): the tail is valid until the next session open → **0 credits** for every reload until Monday.
- Market **open**: TTL = one interval step (1min → 60 s, 5min → 5 min, 1h → 1 h, 1day → until close), capped by the live stream: if the SSE stream delivered prices for this symbol, the provisional bar is already local and S2 can wait for the bucket to close.
- Crypto (24×7): open always; TTL = interval step.

### 3.5 Lightweight path

- **Response size**: S1 asks for ≈ the viewport only (hundreds of bars, tens of KB). Backfill uses 5000-bar pages (one credit, fewest round trips).
- **Compact wire format** on `/api/td/time_series`: the server already parses Twelve Data JSON; it answers the browser with columnar arrays `{t:[], o:[], h:[], l:[], c:[], v:[]}` (numbers, not strings, keys in ms). Parse cost and payload drop; Twelve Data's JSON never reaches the browser.
- **Start fetch before DOM**: the restored snapshot (symbol, interval, viewport) is read synchronously in the constructor, so S1 is issued **before** `buildDom()` / canvas setup, not after `init()`.
- **Upstream keep-alive**: one pooled HTTPS agent to `api.twelvedata.com`; on server start a key-less warm-up request opens TLS (costs no credits: no key, no account).

### 3.6 Honest status (no lying about freshness)

S0 data carries `provenance: 'cache'` and `asOf` of when it was stored. Data status (ADR-0009 axis) adds `cached` ("Показаны сохранённые данные от 12:41, обновляем…") until S1/S2 confirms the tail. If the budget is exhausted, status is `delayed` with the governor's ETA (`x-tide-queue-ms`). A cached tail is never labelled `forming` or `live`.

## 4. Components and placement (fits ADR-0001 / R-01…R-14)

```
Browser (src/)                                           Loopback server (server/)
───────────────────────────────────────────────          ─────────────────────────────────────────
application/core
  LoadPlanner (pure)  viewport+coverage+cache meta  ──►  /api/td/time_series?lane=p0&…
    → ordered LoadIntent[] {stage, lane, range, size}       │
  LoadRunner          generation, abort, merge order        ▼
application/ports                                         CreditGovernor  lanes P0…P4, credit weights,
  HistoryPort  (existing DataSource.loadHistory + lane)                   reservation, header resync
  HeadCachePort   sync get/put small head                 SegmentCache    memory LRU + disk (.cache/td/)
  SegmentCachePort async get/put body segments                            body: no TTL; tail: calendar TTL
  ClockPort                                               UpstreamClient  coalesce, batch symbols,
adapters/browser                                                          keep-alive, scrub key
  LocalStorageHeadCache   (≤ 8 series × ~15 KB, LRU)       FreshnessPolicy calendar-based (src/data/calendars data)
  IndexedDbSegmentCache                                    Wire           columnar bars + x-tide-* headers
adapters/http-client
  TwelveDataSource (columnar decode, lane param)
```

- `LoadPlanner` is pure (no `Date.now`, no DOM, no fetch): input = viewport snapshot, `CoverageMap`, cache metadata, clock value, budget hint; output = intents. It is golden-testable (new vectors `GV-LD-*`).
- `src/sdk/tide.ts` stops orchestrating loads directly: `loadSeries` becomes "plan → run → render on every merge".
- The server modules stay behind R-09 (never reachable from browser entries). The key never enters caches: cache keys are built from the query **before** `apikey` is added (as today), disk cache lives in a git-ignored `.cache/`.

### Wire contract additions (PROPOSED)

| Item | Direction | Meaning |
|---|---|---|
| `lane=p0…p4` | → server | advisory priority |
| `format=columnar` | → server | compact response |
| `x-tide-source: memory \| disk \| upstream` | ← server | where the bars came from |
| `x-tide-as-of` | ← server | when upstream produced them |
| `x-tide-queue-ms` | ← server | time spent waiting for credits |
| `x-tide-credits-left` | ← server | minute budget after this call (from Twelve Data headers) |
| `GET /api/td/budget` | ← server | `{minuteLeft, dayUsed, dayCap, queued: {p0…p4}}` for Dev panel |

## 5. Sequences

**Warm reload (seen before, market closed):** constructor → snapshot → `HeadCache.get` (sync) → first frame **in the first rAF** (`cached`) → S1 hits the server disk cache (0 credits) → status `market_closed`. Twelve Data calls: **0**.

**Cold start, AAPL 1D + compare MSFT,SPY + Events on:** S1 AAPL (P0, 1 credit) → **first show** → S3 `MSFT,SPY` one batch call (P1, 2 credits) → S4 none → S5 earnings (P3, 20 credits — on the free plan waits for an empty minute; DOCUMENTED quota 8/min) → events appear later, chart never waited for them.

**Switch symbol during a cold load:** generation++ → abort S1–S6 of the old symbol (server drops queued P1–P4 for an aborted request) → S0/S1 of the new symbol in P0.

## 6. Implementation order

1. **Done (2026-12-13).** Instrumentation: `src/sdk/loadTiming.ts` (`LoadTimer`), marks `tide:create` / `tide:first-show` / `tide:first-fresh` (detail: instanceId, symbol, interval, `from`, `initial`, `ms`), `diagnostics().timing` (`LoadTiming` in `src/sdk/types.ts`); unit tests `tests/loadTiming.test.ts`.
2. **Done (2026-12-13).** `loadSeries` awaits only the primary; compare pages are requested in parallel and merged by `settleCompares` as they land. A pending comparison takes no part in the common base (`pendingCompare`), so the primary is never normalized against a series that has not loaded. Restored-range and anchor paging (S4) run after the first frame; `resolveAnchorState` no longer starts a second paging loop while a page is in flight. OBSERVED in the playground (hidden pane, rAF replaced by a MessageChannel tick; MSFT delayed 3 s artificially): 15m with AAPL+MSFT — first show 1.3 s, MSFT page at 3.2 s (before: show ≥ 3.2 s); 5m with an anchor — AAPL in % at 317 ms, MSFT joined at ~3.4 s, the AAPL value against the base unchanged (−2.45 %), no false "no common base" notice.
3. Server: `CreditGovernor` with lanes and credit weights; `lane` param; header resync. *Partly done by the product/quota session: credit weights, header resync, `priority=interactive|background` with a 20 % reserve, `/api/td/usage`. Remaining: lanes P0…P4 on top of `priority`, batched compare symbols.*
4. Server: `SegmentCache` on disk + calendar freshness; tail-only revalidation.
5. Client: `HeadCache` (sync S0) + `cached` data status.
6. Client: `LoadPlanner` extracted as pure module + `GV-LD-*` vectors; batch compares; 5000-bar backfill.
7. Columnar wire format, keep-alive warm-up, idle prefetch (P4).

## 7. Alternatives considered

- **Keep `Promise.all`, only shrink pages** — TTFS still bound by the slowest series and by FIFO position; rejected.
- **Browser calls Twelve Data directly** — exposes the key (violates ADR-0002); rejected.
- **Prefetch aggressively on start (all timeframes)** — burns 8 credits/min in seconds and delays the next user action; only spare-credit P4 allowed.
- **Service Worker cache** — adds a second cache layer with its own lifecycle; IndexedDB + `localStorage` head are enough for v0.1.
- **`/batch` POST endpoint for mixed work** — credit accounting for it is ambiguous in Twelve Data docs (DOCUMENTED conflict); use query-string symbol batching for `time_series` only.

## 8. Failure criteria

- With a warm browser cache, `tide:first-show − tide:create` > 50 ms.
- A primary-series request waits in the server queue while P2–P4 work was dispatched in the same minute.
- Any Twelve Data 429 caused by the governor's own accounting (credits mis-counted).
- A cached tail shown with status `forming`/`live`, or a stale-generation response merged (GV-AD-03).
- Reloading an unchanged series with the market closed spends credits.
- The API key appears in any cache file, response header or browser storage.

## 9. Open questions

- Is `/earnings` available on the owner's plan at 20 credits within an 8/min quota? If a single call exceeds the minute budget, the governor must report "events need a paid plan" instead of waiting forever.
- `HeadCache` size per series vs `localStorage` 5 MB shared with the research snapshot (ADR-0007): proposed cap 128 KB total.
- Should S0 render for a restored `range` viewport that lies outside the cached head, or wait for S1? Proposed: show the head with an "returning to saved range" note.
