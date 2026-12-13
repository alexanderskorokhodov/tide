# ADR-0013 · Signal Engine: user rules over the price stream (vertical slice v0.1)

- Status: **Accepted** (owner decision, 2026-12-13) · reversible
- Scope: one rule kind — `price-move` (price change ≥ X % within N seconds) — on live `PriceObservation`s; public SDK `setRules` / `onSignal` / `getSignals`; markers on the price chart.
- Out of scope (separate tasks): second-resolution bars (`1s` interval), volume anomalies, earnings-surprise rules, corporate announcements (`/press_releases`), server-side monitoring after the page is closed, persistence of rules and signals in the research snapshot.

## Context
Tide already turns the provider stream into bars (Market Data: `classifyObservation` → `SeriesStore`) and reads external publications as `MarketEvent`s (Research: earnings, dividends, splits). Users also want the chart to point at meaningful changes **now**: "tell me when BTC/USD moves 1 % within a minute". This is not an external event and not a bar: it is a conclusion drawn by a user-defined rule from observations, and it must be reproducible (same observations + same rule version → same signals) and honest about missing data (no signal from an incomplete window, no signal about the past presented as current).

## Decision

### 1. A separate domain context `domain/signals` (`src/core/signals.ts`)
- Pure TypeScript: no DOM, timers, `Date.now()` or I/O. **Time is passed in** (`now`, wall clock of the host) next to each observation's own source time. The percent formula comes from `domain/research` (`pctChange`), so there is one definition of "%" in the code base (R-14).
- Allowed dependencies: `domain/shared`, `domain/research`. Consumers: `sdk` (composition), `application/*`, `presentation/render-model`.
- Signals are **not** `MarketEvent`s. They have their own types (`SignalRule`, `SignalOccurrence`), their own store (the engine's bounded history) and their own marker on the chart (a triangle on the price, not a circle in the event strip). Event Compare, event metrics and event alignment never read signals.

### 2. Input: every valid `PriceObservation`, independent of bar classification
The engine is fed with **observations**, not bars, before and regardless of the `UpdateDecision` of the bar classifier. An observation the classifier marks `late`, `reconcile` (bucket already official / not held) or that falls outside the regular session is still a correct price observation. Bars (history pages, reconciliation, host-pushed candles) never create signals: a bar is an interval summary, not an instant.

**Measured on the live stream (2026-12-13, `/api/td/stream`, BTC/USD, 75 s):** Twelve Data stamps every price with a **whole minute** (`timestamp % 60 = 0`) while sending ~1 price per second; within one stamp the price often returns to an earlier value (16 times in 71 prices). Two consequences:
- **Bar classifier fix.** `classifyObservation` used to treat any already-seen `(time, price)` as a duplicate, so a price returning within a stamp (A, B, A) left the forming close at B — a correct observation inside the minute bar was lost. Now, under `last-arrival-wins`, a seen `(time, price)` whose time equals the close-observation time of its provisional bar and whose price differs from the current close is a new observation (`replace`, `same-time-arrival-order`); an exact repeat of the close stays `duplicate`. Golden case GV-UC-04 and a regression test in `tests/signals.test.ts`. Trade-off: without a sequence id, a genuine re-delivery after a different price within the same stamp also moves the close.
- **Two clocks in the Signal Engine** (§4): source time cannot place a price inside a 60-second window, so windows run on receipt time.

### 3. Bounded buffer per symbol
An append-only ring buffer (`Float64Array` receivedAt / sourceTime / price, capacity 4096 by default) per symbol that at least one rule watches. Observations received before `latest − max(windowSec + maxGapSec)` over that symbol's rules are trimmed; capacity overflow evicts the oldest and is counted (`evicted`). An eviction inside a window shows up as an incomplete window, never as a wrong base. Symbols without rules are not buffered.

### 4. `price-move` rule semantics (rule kind `price-move`, semantics v1)
Parameters: `windowSec` N (5…3600), `thresholdPct` X (> 0), `direction` (`up` | `down` | `both`, default `both`), `maxGapSec` G (default `min(15, N)`), `maxAgeSec` A (default 10), `cooldownSec` C (default N), `rearmFraction` F (default 0.5).

Each observation carries two times: **source time** S (`PriceObservation.time`, provider stamp) and **receipt time** R (host clock when Tide received it, passed by the SDK). Each is used only for what it can answer:

| Clock | Used for |
|---|---|
| Receipt time R | Window axis: base, completeness, gaps, cooldown, occurrence id. Kept monotonic (a host clock step back is clamped to the previous R). |
| Source time S | Order (a price stamped before one already held is refused: `out-of-order`), freshness, and the bar a signal is drawn on (the bar of S, the same rule as the classifier). The engine reports the **observed source resolution** per symbol: 60 000 ms while every stamp is a whole minute, otherwise 1 000 ms. |

Evaluation happens for every accepted observation (R, S, P):

| Question | Rule |
|---|---|
| **Base observation** | The last buffered observation received at `≤ R − N` — the price in effect at the start of the window ("as-of"), never one from inside the window and never from the future. |
| **Change** | `pctChange(P, base.price)` in % (5 = +5 %), from `domain/research`. |
| **Window completeness** | Required: a base exists (`insufficient-window/no-base` while warming up); the base was received not before `R − N − G` (`base-too-old`); every gap between consecutive receipts from the base to R is ≤ G (`gap`). The provider has no sequence numbers, so completeness means "no silence longer than G", not "every trade seen". |
| **Freshness** | Delivery lag `R − S ≤ A + resolution`, otherwise `stale/too-old`; `S − R ≤ A`, otherwise `stale/clock-skew`. With minute stamps a price can honestly be up to 60 s + A "older" than its receipt; with second stamps only A + 1 s. A stale observation is buffered (it can be a base later) but cannot fire. |
| **Firing** | `up`: change ≥ X; `down`: change ≤ −X; `both`: |change| ≥ X (1e-9 tolerance for float rounding). |
| **Re-firing** | After firing the rule is **disarmed**. It re-arms only when both hold: at least C seconds have passed since the firing observation, and a complete, fresh evaluation shows the move has calmed: `up`: change ≤ X·F, `down`: change ≥ −X·F, `both`: |change| ≤ X·F. A move that keeps going produces one occurrence. |
| **Out-of-order / duplicates** | A price stamped before the latest held one is refused and never evaluated (no retroactive signals). A repeated price is not dropped: with minute stamps "same price again" is a real observation that keeps the window free of gaps. |
| **Reconnect** | A transport break (`retrying` / `offline` from the data source) is a **discontinuity** for every buffered symbol: the buffer is cleared and prices stamped before the last pre-break one are refused (`before-discontinuity`). Windows after a reconnect need N seconds of fresh observations again; history reconciliation never creates signals. Armed/disarmed state survives the break, so a move that already fired is not reported twice. In manual ingestion (host `pushLiveUpdate`) the host does not report transport state; the gap criterion G is the safety net there. |
| **Determinism** | Replaying the same (observation, receipt time) log with the same rule versions gives the same occurrences and ids. Live receipt times are not reproducible across runs by nature. |

### 5. Rule identity and versioning
`SignalRule` = `{ kind, id, version, symbol, …params }`. A rule's identity is `id@version`; every `SignalOccurrence` carries `rule: { id, version, kind, params }` (the resolved parameters, defaults filled in), so a signal can be explained and reproduced after the rule changes.
- `setRules(rules)` replaces the whole set and returns `{ accepted, rejected }` (structured, never throws for bad input).
- Same `id` and `version` with different parameters → rejected (`version-conflict`); a lower version than one already seen → rejected (`stale-version`); a higher version resets that rule's state; identical re-submission keeps the state (idempotent).
- Duplicate `id` in one call → the later one is rejected (`duplicate-id`).

### 6. `SignalOccurrence` (schema 1)
`{ schema: 1, id: "<ruleId>@v<version>/<symbol>/<receivedAt>", rule {id, version, kind, semantics, params}, symbol, detectedAt, base {receivedAt, sourceTime, price}, current {receivedAt, sourceTime, price}, changePct, direction: up|down, window { seconds, from, to, observations, maxGapMs, sourceResolutionMs } }`. `detectedAt` = receipt time of the observation that completed the move.

### 7. SDK and rendering
- `tide.setRules(rules) → SetRulesResult`, `tide.onSignal(fn) → unsubscribe` (also `subscribe('signal', …)`), `tide.getSignals() → SignalsState` (rules with armed state and last evaluation, buffers, occurrences). Signals are evaluated for the symbols the instance actually observes (primary and comparisons); `SignalsState.observing` lists them.
- Rendering: occurrences for the primary symbol are projected onto the bar that contains `current.sourceTime` on the current interval and drawn as an up/down triangle on the `indicators` layer (invalidation cause `annotations`). They survive interval changes because the projection uses time, not indices.
- The SDK glue lives in `src/sdk/signals.ts`; `tide.ts` only forwards observations, transport breaks and frame data.

### 8. No synthetic market signals (ADR-0011)
The product never generates or replays artificial observations to show a signal. Synthetic observations exist only in `tests/signals.test.ts`.

## Alternatives
- **Signals as `MarketEvent` with `type: 'signal'`.** One marker pipeline, but it mixes an external publication with a rule's conclusion; Event Compare would start aligning rule hits as if they were earnings. Rejected.
- **Evaluate on bars (e.g. close-to-close of 1-minute bars).** Simpler, but loses observations inside a bar, ties the rule to the chart interval and is blind to sub-minute moves. Rejected; second-resolution bars are a separate product task, not a dependency.
- **Stream processor outside the library (Kafka/Flink/Redpanda).** Gives monitoring with the page closed, but adds infrastructure the prototype does not need at ~1 observation/s per instrument. Rejected for v0.1; a server-side loop would reuse this pure module.
- **Base = the first observation inside the window.** Makes the window shorter than N whenever observations are sparse and silently changes the meaning of N. Rejected in favour of the as-of base.

## Cost and consequences
- Monitoring works only while a Tide instance is alive and subscribed; closing the page stops it.
- Windows depend on receipt time: network jitter and provider batching shift the window edges by up to ~1 s (measured spacing ~1 s); a burst of delayed deliveries can compress a move in time. Freshness still bounds how old the prices are.
- Completeness is defined by silence (gap ≤ G), not by sequence numbers, which the provider does not supply.
- Free-plan Twelve Data streams only some symbols; a rule for a symbol the instance does not observe stays without evaluations (visible in `getSignals()`).
- Rules and occurrences are not persisted in the research snapshot yet.

## Failure criterion
The decision is wrong if a signal is ever produced from a bar, from an observation delivered later than `maxAgeSec` + source resolution, from a price stamped before one already held, from a window with a gap > G, from a base received after `R − N`, twice for one continuing move, or differently for the same (observation, receipt time) log and rule version. Each of these is a test in `tests/signals.test.ts`.
