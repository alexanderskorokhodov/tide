# 02 · Ubiquitous Language

Status: **PROPOSED**. One word — one meaning within a context. Code terms (types, functions, SDK events) use the English column verbatim. UI labels may be localized but may not change the meaning. Sources of meaning: MET-001…012, API-006/014/028–036, UXE-002/013/016/024–029, contract §5, §10, §15.

Legend: **Owner** — the only context allowed to create/change the value. VO — value object, E — entity/aggregate root, S — domain service, Ev — domain event.

## Shared Kernel

| Term | Kind | Definition | Unit / format | Must not be confused with |
|---|---|---|---|---|
| `UtcMillis` | VO (branded number) | An exact instant | integer ms since Unix epoch, UTC | `TradingDate`, local time, `Date` |
| `TradingDate` | VO (branded string) | Exchange-local trading date, no time of day | `YYYY-MM-DD` | UTC midnight, `UtcMillis` |
| `DurationMs` | VO | Duration | ms | number of bars |
| `Percent` | VO | Percentage change | `%` (5 = +5%) | fractions (0.05), pp |
| `PercentagePoints` | VO | Difference of two `Percent` values | `pp` | `%` |
| `DomainError` | VO | Typed refusal (code + details), not an exception | `{code, …}` | `Error` with a message |

## Market Data (MD)

| Term | Kind | Definition | Invariant / rule |
|---|---|---|---|
| `InstrumentRef` | VO | Instrument identity at the source: `symbol` + `mic`/exchange + `currency` + `assetType` | A bare ticker is not enough; equality over all fields |
| `Interval` | VO | Bar size: `1s`,`5s`,`15s` (receipt intervals, ADR-0015), `1min`,`5min`,`15min`,`1h`,`1day`,`1week` | Intraday ↔ "session-dated" (1day+) are different key families; receipt intervals are a third family keyed by `ReceivedAt` |
| `ReceiptInterval` / receipt bar | VO | `1s`,`5s`,`15s`: a provisional bar keyed `floor(ReceivedAt / step) · step` — prices that **reached Tide** in that bucket (ADR-0015) | Never keyed by the source stamp, never official, never cached, reconciled or merged with history; live only (a reload starts empty); bounded (`capacity`, ≤ 1.25×); UI time says "received" |
| `SessionPolicy` | VO | `regular` (the only one in v0.1) \| `extended` | Part of `SeriesKey` |
| `AdjustmentPolicy` | VO | `splits` \| `none` \| `all` | Part of `SeriesKey`; series with different policies are not comparable |
| `SeriesKey` | VO | `InstrumentRef + Interval + SessionPolicy + AdjustmentPolicy + sourceId` | Everything that changes values is part of the key |
| `BarKey` | VO | Bar identity: intraday → `open: UtcMillis`; 1day → `date: TradingDate`; 1week → `TradingDate` of the week's Monday | Unique within a `SeriesKey` |
| `Bar` | VO | OHLCV of one interval: `key, open, high, low, close, volume, finality` | `low ≤ min(open,close) ≤ max(open,close) ≤ high`; prices finite and > 0; `volume ≥ 0` or `null` (= unknown, **not 0**) |
| `BarFinality` | VO | `final` (from history) \| `provisional` (built locally from observations) | Final wins over provisional during reconciliation |
| `PriceObservation` | VO | A price observation from the stream: `instrument, price, observedAt: UtcMillis, dayVolume?`. `observedAt` is the **source** time, never the arrival time | **Not a trade and not a candle**; `dayVolume` is cumulative and never summed. Feeds two consumers independently: the bar classifier (MD) and the Signal Engine (SG); a `late`/`reconcile` outcome for bars does not make the observation invalid for signals (ADR-0013) |
| `FormingBar` | — (role of a provisional bar) | The latest provisional bar still accepting observations | Exactly one per `SeriesKey` |
| `HistoryBatch` | VO | History response: `requestedRange, coveredRange, bars, fetchedAt, source, earliestAvailable?` | An empty response ≠ end of history |
| `SeriesStore` | E (aggregate root per `SeriesKey`) | Holds bars, coverage, gaps, revision | See INV-MD-* in [03-domain-model](03-domain-model.md) |
| `SeriesReadModel` | VO (immutable) | Read-only series snapshot for other contexts: `bars`, `revision`, `coverage`, `gaps` | Never mutated; a new revision → a new object |
| `CoverageMap` | VO | Ranges `loaded` \| `loadedEmpty` \| `failed` \| `uncertain` | Loading is a runtime status, not a domain one |
| `GapRecord` | VO | Bars expected by the calendar but missing: `fromKey, toKey, expectedCount, cause: missing_in_source \| stream_gap, repair: pending \| repaired \| unrepairable` | A gap is **not filled** with fake candles |
| `SessionCalendar` | VO | Exchange trading sessions: for a `TradingDate` → `{open: UtcMillis, close: UtcMillis, early?: boolean}` or "non-trading day"; plus `zoneId` | Data arrives **explicitly** through `CalendarPort`; the domain neither computes DST nor knows holidays by itself |
| `Revision` | VO | Monotonic change number of a `SeriesStore` | Derived calculations are invalidated by revision |
| `Provenance` | VO | `source` (`twelve-data` \| `manual`; `fixture-demo` only in test data), `fetchedAt`, `synthetic: boolean` | The product never shows `synthetic=true` data (ADR-0011); if synthetic data ever reaches the UI it must be labelled **Demo Data** |

## Charting (CH)

| Term | Kind | Definition | Rule |
|---|---|---|---|
| `XDomain` | VO | Nature of the X axis: `time` (`UtcMillis`/`TradingDate` values projected onto ordered slots) \| `sessionOffset` (integers k) | CH does not know what a value means financially |
| `Viewport` | VO | Visible window in domain coordinates: `{mode: "range", from, to}` \| `{mode: "followLive", span, rightOffset}` | **Never** array indices or pixels |
| `ChartView` | E (aggregate root per chart instance) | Viewport + `chartType` + `priceScaleMode` (`auto`/`manual`) + `valueMode` (`price`/`percent`) + plot area size | Cannot change `ResearchSession` |
| `TimeScale` | S/VO | Slot ↔ x px mapping for the given viewport and width | Zoom keeps the domain point under the cursor fixed |
| `PriceScale` | S/VO | value ↔ y px mapping; autoscale over the visible slice | Autoscale uses visible values only |
| `CrosshairSelection` | VO (ephemeral) | Selected slot + snap to bar; pinnable on touch | A candle is an interval, not the price at the cursor instant |
| `OverviewWindow` | VO | Position of the `Viewport` within full coverage + `homeViewport` for "go back" | Orientation only, not a second research chart |
| `PlotPrimitive` | VO | Draw-ready primitives (rect/line/text/marker) | Produced by presentation, drawn by the adapter |

## Research & Comparison (RC)

| Term | Kind | Definition | Rule |
|---|---|---|---|
| `ResearchSession` | E (aggregate root per Tide instance) | Subject of research: primary `InstrumentRef`, `Interval`, `ResearchMode`, `AnchorIntent?`, comparison set, selected event, compared events, `EventWindow` | All changes are atomic and validated in one method; see INV-RC-* |
| `ResearchMode` | VO | `price` \| `compareInstruments` \| `compareEvents` | Compare instruments and Compare events are **different operations** (UXE-016/017) |
| `AnchorIntent` | VO | What the user pinned: `{at: TradingDate}` (close of a trading date) \| `{at: UtcMillis, interval}` (close of a completed bar) + `field: "close"` | Stored in the snapshot; independent of the viewport |
| `ResolvedBase` | VO | Actual base for a set of series: `baseKey`, `baseCloseAt: UtcMillis`, `values: Map<SeriesKey, price>`, `shiftedFromIntent: boolean` | Only from **completed** bars with `time ≤ intent`; never from the future |
| `CommonBasePolicy` | VO | `maxLookbackSlots` (default **0**) | The base moves back only explicitly, with the actual date shown |
| `AnchorRepresentation` | VO | Result of an interval change: `exact` \| `coarsened{explanation, suggestion}` \| `unavailable{reason}` | Coarsened is never applied silently |
| `ComparisonSpec` | VO | For `compareInstruments`: primary + 1..2 `InstrumentRef` + anchor + `CommonBasePolicy` | Same `SessionPolicy`, `AdjustmentPolicy`, `currency`; no duplicates |
| `ReturnSeries` | VO | Points `{x, value: Percent \| null, sourceKey}` | `null` = missing, not 0 and not interpolated |
| `ReturnDifference` | VO | `R_a − R_b` in `PercentagePoints` at a common x | Descriptive difference, **not** an abnormal return |
| `EventRef` | VO | An event: `id, instrument, type: "earnings", date: TradingDate, timing: EventTiming, provenance` | Never converted into an invented timestamp |
| `EventTiming` | VO | `bmo` (before open) \| `amc` (after close) \| `dmh` (during market hours) \| `unknown` | From Twelve Data: `Pre Market`→`bmo`, `After Hours`→`amc`, `Time Not Supplied`→`unknown` (translated in the ACL) |
| `EventPrecision` | VO | `sessionTimed` (date + timing) \| `exactInstant` (verified instant; unused in v0.1) \| `dateOnly` | v0.1 does not claim an exact publication time |
| `SessionOffset` | VO (integer) | k — trading-session number relative to the reacting one: −1 = base, 0 = first reacting, +1, +2… | Counted **from the calendar**, not from received bars |
| `EventAlignment` | VO | `{baseSession: TradingDate, reactingSession: TradingDate, mixedSession: boolean}` | `mixedSession=true` for `dmh` |
| `EventWindow` | VO | `[from: SessionOffset, to: SessionOffset]`, `from ≤ −1 < 0 ≤ to` | The same for all compared events |
| `EventTrajectory` | VO | `ReturnSeries` over `SessionOffset` for one event + the actual date of each point | Each event has its own base |
| `Unalignable` | VO | Refusal reason: `timing_unknown` \| `timing_inconsistent` \| `base_missing` \| `calendar_unknown` \| `outside_calendar_range` \| `not_previous` | Shown to the user, never hidden |

### Domain events (RC, only semantically meaningful ones)

`AnchorPinned`, `AnchorCleared`, `ComparisonChanged`, `EventSelected`, `EventComparisonChanged`, `InstrumentChanged`, `IntervalChanged`. MD: `CoverageChanged`. These are return values of aggregate methods, not an event bus.

## Signals (SG) — ADR-0013

A signal is a **conclusion of a user rule over observations**, not an external publication. It never becomes a `MarketEvent`/`EventRef`, and Event Compare never reads it.

| Term | Kind | Definition | Rule |
|---|---|---|---|
| `SignalRule` | VO | A user rule: `kind` (`price-move` in v0.1), `id`, `version`, `symbol`, parameters (`windowSec`, `thresholdPct`, `direction`, `maxGapSec`, `maxAgeSec`, `cooldownSec`, `rearmFraction`) | Identity is `id@version`; the same `id@version` with different parameters is refused (`version-conflict`); a lower version than one already seen is refused |
| `ReceivedAt` | VO (`UtcMillis`) | Host clock when Tide received an observation | The axis of signal windows; never shown as the market time of a price |
| `SourceResolution` | VO | Observed granularity of `PriceObservation.time` per symbol: 60 000 ms while all stamps are whole minutes (Twelve Data stream, measured 2026-12-13), else 1 000 ms | Freshness tolerance; reported in `getSignals().buffers` |
| `SignalWindow` | VO | `[R − N, R]` in **receipt** time for the latest observation R; base = last observation received at `≤ R − N` | Complete only if a base exists, it was received not before `R − N − maxGap`, and no silence between receipts exceeds `maxGap` |
| `SignalEvaluation` | VO | Result of one rule on one observation: `fired` \| `below-threshold` \| `cooling` \| `insufficient-window(no-base\|base-too-old\|gap)` \| `stale(too-old\|clock-skew)` | Every non-firing reason is explicit; nothing is silently skipped |
| `SignalOccurrence` | VO (immutable) | One firing: `id`, `rule {id, version, kind, semantics, params}`, `symbol`, `detectedAt`, `base` and `current` (`receivedAt`, `sourceTime`, `price`), `changePct` (`Percent`), `direction`, `window` | Deterministic `id` = `<ruleId>@v<version>/<symbol>/<receivedAt>`; never produced from a bar, a stale or out-of-order observation or an incomplete window |
| `Discontinuity` | VO | A transport break (reconnect) for a symbol's stream | Clears the buffer; prices stamped before the last pre-break one are refused; armed state is kept |
| `Armed` / `Cooling` | state of a rule | After firing the rule cools down; it re-arms only after `cooldownSec` **and** a complete window where the move is ≤ `thresholdPct × rearmFraction` | One continuing move → one occurrence |

Forbidden in SG: "alert/trade signal/buy/sell" (no recommendation is implied), "live" for a stale evaluation, "significant" (no statistical model) — use "price moved ≥ X % in N s".

## Host / Presentation / Persistence

| Term | Definition |
|---|---|
| `TideInstance` | An instance created by `createTide`; owns its runtime scope; `destroy()` is idempotent |
| `ResearchSnapshot` | Versioned JSON: `{schema:"tide.research", version, scope, research, view}` — intents and domain coordinates, **no bars and no secrets** |
| `SnapshotScope` | Storage key set by the host: `app/userScope/widgetKey/schemaVersion` |
| `SemanticEvent` (SDK) | `instrumentSelected`, `pointFocused`, `rangeChanged`, `anchorChanged`, `comparisonChanged`, `eventSelected`, `statusChanged`, `persistenceUnavailable` |
| `TransportStatus` | `idle`/`connecting`/`open`/`retrying`/`offline`/`closed`/`auth_error` |
| `DataStatus` | `empty`/`loading`/`cached`/`forming`/`reconciling`/`partial`/`history_covered` — an **independent axis** from transport |
| `Demo Data` | Label reserved for `Provenance.synthetic=true`; since ADR-0011 synthetic data exists only in tests |

## Words forbidden in v0.1 code and UI

| Do not use | Why (source) | Use instead |
|---|---|---|
| "impact", "caused by event", "reaction caused by" | Causality is not established (MET-003/005, UXE-029) | "change after event" |
| "abnormal return", "CAR", "alpha" | No expected-return model (MET-004/005) | "return difference, pp" |
| "total return", "portfolio return" | No dividends/reinvestment (workspace §9.1) | "price change, %" |
| "buyers/sellers dominated" | OHLCV carries no aggressor direction (MET-010) | "volume" |
| "significant", p-value | No statistical model (MET-012) | — |
| "live" for delayed, cached or closed-session data | Real data can still be stale: free-plan queueing, cache, closed market (ADR-0011, contract §11) | "delayed", "as of <time>", "session closed" |
| "session N" without a calendar | Number of bars ≠ number of sessions (workspace §9.2) | `Unalignable(calendar_unknown)` |
| "index", "array offset" in snapshot/viewport | Prepending history changes indices (contract §8) | `UtcMillis`/`TradingDate` |
