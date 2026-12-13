# 03 · Tactical Domain Model, invariants, use cases and ports

Status: **PROPOSED**. Signatures are a design contract, not existing code. Every invariant has **one owner** and a **golden/behaviour test** (see [05-golden-vectors](05-golden-vectors.md)). Formulas are not duplicated in Canvas, UI, SDK callbacks or adapters.

Style: plain types + small classes where a consistency boundary is needed (`SeriesStore`, `ResearchSession`, `ChartView`). No inheritance, ORM, repository-per-entity, CQRS or event sourcing. Errors are `Result<T, DomainError>`, not exceptions (an exception = a bug).

---

## 1. Shared Kernel (`src/domain/shared`)

```ts
type UtcMillis = number & { readonly __brand: 'UtcMillis' };     // integer ms
type TradingDate = string & { readonly __brand: 'TradingDate' };  // 'YYYY-MM-DD'
type Percent = number & { readonly __brand: 'Percent' };
type PercentagePoints = number & { readonly __brand: 'PercentagePoints' };
type Result<T, E extends DomainError = DomainError> = { ok: true; value: T } | { ok: false; error: E };
interface DomainError { readonly code: string; readonly detail?: Readonly<Record<string, unknown>> }

utcMillis(n: number): Result<UtcMillis>          // integer, finite
tradingDate(s: string): Result<TradingDate>      // strict YYYY-MM-DD, a real calendar date
compareTradingDate(a, b): -1 | 0 | 1             // lexicographic = chronological
positiveFinite(n: number): Result<number>
```

| ID | Invariant | Test |
|---|---|---|
| INV-SK-1 | `TradingDate` and `UtcMillis` are incompatible at the type level (assignment is a compile error) | `tests/architecture/type-brands.test-d.ts` (negative type test) |
| INV-SK-2 | VO constructors reject NaN/±Inf/non-integer ms/`2026-02-30` | GV-SK-01 |

---

## 2. Market Data (`src/domain/market-data`)

### Value objects

```ts
interface InstrumentRef { symbol: string; mic: string; currency: string; assetType: 'equity'|'etf'|'index'|'crypto'|'fx'|'other' }
type Interval = '1min'|'5min'|'15min'|'1h'|'1day'|'1week';
interface SeriesKey { instrument: InstrumentRef; interval: Interval; session: 'regular'|'extended'; adjustment: 'splits'|'none'|'all'; sourceId: string }
seriesKeyId(k: SeriesKey): string               // canonical stable string id
type BarKey = { kind: 'intraday'; open: UtcMillis } | { kind: 'dated'; date: TradingDate };
interface Bar { key: BarKey; open: number; high: number; low: number; close: number; volume: number | null; finality: 'final'|'provisional' }
interface PriceObservation { instrument: InstrumentRef; price: number; observedAt: UtcMillis; dayVolume: number | null }
interface HistoryBatch { seriesKey: SeriesKey; requested: KeyRange; covered: KeyRange | null; bars: readonly Bar[]; fetchedAt: UtcMillis; provenance: Provenance }

class SessionCalendar {                          // immutable, built from CalendarV1 data
  static fromSpec(spec: CalendarSpec): Result<SessionCalendar>   // zoneId + list of sessions/holidays for a range
  session(d: TradingDate): { open: UtcMillis; close: UtcMillis; early: boolean } | null
  isTradingDay(d): boolean
  nextSession(d): TradingDate | null             // strictly after d
  prevSession(d): TradingDate | null             // strictly before d
  sessionOf(t: UtcMillis): TradingDate | null    // which session contains the instant
  coverage(): { from: TradingDate; to: TradingDate }   // outside → 'outside_calendar_range'
}
bucketOf(t: UtcMillis, interval, cal): BarKey | null   // null = outside a session
```

`SessionCalendar` **does not call** `Intl`/a tz database: the open/close instants of each session arrive precomputed from `CalendarPort` (the adapter may use `Intl`, the domain may not). See ADR-0003.

### Aggregate `SeriesStore` (one per `SeriesKey`)

```ts
class SeriesStore {
  constructor(key: SeriesKey, calendar: SessionCalendar, policy: MergePolicy)
  applyHistory(batch: HistoryBatch): Result<MergeResult>
  applyObservation(obs: PriceObservation, arrivalSeq: number): ObservationOutcome
  markStreamGap(from: UtcMillis, to: UtcMillis): GapRecord
  read(): SeriesReadModel                        // immutable, cached per revision
}
type ObservationOutcome =
  | { kind: 'formingUpdated' | 'formingOpened'; revision: number }
  | { kind: 'duplicateIgnored' }
  | { kind: 'staleNeedsReconcile'; range: KeyRange }      // older than the late window
  | { kind: 'outsideSession' }
  | { kind: 'rejected'; error: DomainError };
interface MergeResult { inserted: number; replaced: number; unchanged: number; provisionalFinalized: number; coverageChanged: boolean; revision: number }
```

| ID | Invariant | Test |
|---|---|---|
| INV-MD-1 | Bars in a `SeriesStore` are strictly ordered and unique by `BarKey` | GV-MD-01 (repeated snapshot) |
| INV-MD-2 | Re-applying the same `HistoryBatch` is idempotent: `inserted=0`, `replaced=0`, the bar count does not grow | GV-MD-01 |
| INV-MD-3 | A final bar from history replaces a provisional one with the same key; a provisional bar never replaces a final one | GV-MD-02 |
| INV-MD-4 | An observation changes only the provisional bar of its bucket: `high=max`, `low=min`, `open` = price with the smallest `observedAt` (tie → smallest `arrivalSeq`), `close` = price with the largest `observedAt` (tie → largest `arrivalSeq`) — a local rule, **not** exchange order | GV-MD-03 |
| INV-MD-5 | An observation whose bucket is final or older than `policy.lateWindowBuckets` from the forming bar does not change bars → `staleNeedsReconcile(range)` | GV-MD-02, GV-MD-04 |
| INV-MD-6 | An identical observation (`observedAt`, `price`) repeated → `duplicateIgnored`; the same timestamp with a different price is **not** a duplicate | GV-MD-03 |
| INV-MD-7 | `volume` of a provisional bar is `null`; `dayVolume` is never summed into bar volume | GV-MD-03 |
| INV-MD-8 | A calendar gap → `GapRecord`, no fake candles and no zero volumes; a closed exchange (non-trading day) is **not** a gap | GV-MD-05 |
| INV-MD-9 | A bar with inconsistent OHLC or a non-finite/non-positive price is rejected (`invalid_bar`) and never enters the store | GV-MD-06 |
| INV-MD-10 | A batch with a foreign `SeriesKey` is rejected (`series_key_mismatch`) | GV-MD-06 |
| INV-MD-11 | `revision` grows monotonically on every change; the read model is a new object per revision | unit |
| INV-MD-12 | Prepending history does not change the values of existing bars | GV-RC-03 |

---

## 3. Charting (`src/domain/charting`)

```ts
// Persisted form (snapshot): domain keys, no indices and no pixels
type Viewport = { mode: 'range'; from: XValue; to: XValue } | { mode: 'followLive'; spanSlots: number; rightOffsetSlots: number };
type XValue = { domain: 'time'; key: BarKey } | { domain: 'sessionOffset'; k: number };
// Working form inside ChartView: the left edge is anchored to a domain key + a fractional slot part.
// p (position in slots) = index(leftKey) + leftFraction + px / barSpacing;  barSpacing = width / spanSlots
interface ViewWindow { leftKey: XValue; leftFraction: number /* [0,1) */; spanSlots: number /* float */ }
class ChartView {
  constructor(init: { viewport: Viewport; chartType: 'candles'|'line'; priceScaleMode: 'auto'|'manual'; size: { width: number; height: number } })
  zoomAt(anchorX: XValue, factor: number, slots: SlotIndex): ChartView      // the domain point under the cursor stays fixed
  panBy(slotsDelta: number, slots: SlotIndex): ChartView
  resize(size): ChartView                                                     // viewport does not change
  reset(home: Viewport): ChartView
  setChartType / setPriceScaleMode / followLive / stopFollow
}
interface SlotIndex { /* ordered X slots of the current series; built from SeriesReadModel or from SessionOffset */ }
timeScale(view: ChartView, slots: SlotIndex): { toPx(x: XValue): number; fromPx(px: number): XValue }
autoscale(visibleValues: Iterable<{ low: number; high: number }>, padding: number): { min: number; max: number }
hitTest(px, py, scales, primitivesIndex): CrosshairSelection
```

| ID | Invariant | Test |
|---|---|---|
| INV-CH-1 | `Viewport` is expressed in domain coordinates; neither array indices nor pixels are persisted | type + snapshot schema test |
| INV-CH-2 | `zoomAt` keeps the domain point under the cursor (|Δpx| ≤ 0.5) | GV-CH-01 |
| INV-CH-3 | `resize` keeps viewport `from/to`; only density changes | GV-CH-02 |
| INV-CH-4 | Prepending history does not change viewport `from/to` (SlotIndex indices change, domain values do not) | GV-CH-03 |
| INV-CH-5 | Span is bounded: `minSlots ≤ span ≤ maxSlots`; zooming beyond is clamped, not an error | unit |
| INV-CH-6 | Autoscale uses visible values only; an empty visible slice → keep the previous scale | unit |
| INV-CH-7 | `ChartView` neither imports nor changes RC (statically: rule R-03) | test:architecture |

---

## 4. Research & Comparison (`src/domain/research`)

### Aggregate `ResearchSession`

```ts
class ResearchSession {
  static create(init: { instrument: InstrumentRef; interval: Interval }): ResearchSession
  static restore(state: ResearchState): Result<ResearchSession>     // same checks as commands
  changeInstrument(i: InstrumentRef): Change                       // clears event selection; anchor intent is kept
  changeInterval(i: Interval, cal: SessionCalendar): Change & { anchor: AnchorRepresentation }
  pinAnchor(intent: AnchorIntent): Result<Change>
  clearAnchor(): Change
  setComparisonInstruments(list: InstrumentRef[]): Result<Change>
  setMode(m: ResearchMode): Result<Change>
  selectEvent(e: EventRef | null): Result<Change>
  setComparedEvents(selected: EventRef, previous: EventRef[]): Result<Change>
  setEventWindow(w: EventWindow): Result<Change>
  state(): ResearchState                                            // serializable, no bars
}
type Change = { session: ResearchSession; events: ResearchDomainEvent[] }
```

### Domain services (pure functions)

```ts
pctChange(value: number, base: number): Result<Percent>                              // 100*(value/base-1); base>0, finite
returnDifference(a: Percent|null, b: Percent|null): PercentagePoints | null
resolveCommonBase(intent: AnchorIntent, series: SeriesReadModel[], cal, policy): Result<ResolvedBase, NoCommonBase>
normalizeSeries(series: SeriesReadModel, base: ResolvedBase): ReturnSeries           // null for gaps
anchorRepresentation(intent: AnchorIntent, newInterval: Interval, cal): AnchorRepresentation
checkComparable(a: SeriesKey, b: SeriesKey): Result<void>                             // session, adjustment, currency
alignEvent(e: EventRef, cal: SessionCalendar): Result<EventAlignment, Unalignable>
eventTrajectory(al: EventAlignment, daily: SeriesReadModel, w: EventWindow, cal): Result<EventTrajectory, Unalignable>
reactionSummary(traj: EventTrajectory): { change0: Percent|null; changeTo: Percent|null; window: EventWindow }
previousEvents(all: EventRef[], selected: EventRef): EventRef[]                       // same instrument and type, strictly earlier
```

### Fixed Anchor rules (details — ADR-0004)

1. `AnchorIntent` = the **close** of a selected completed bar: for `1day` — close of trading date `D`; for intraday — close of the bar opened at `t`.
2. `resolveCommonBase`: candidate = the latest calendar slot `≤ intent` where **every** series has a valid final or provisional bar; the backward search is limited to `policy.maxLookbackSlots` (default 0). Never forward.
3. No candidate → `NoCommonBase{ reason: 'missing_in', series, suggestion?: nearestEarlierCommonKey }` — the UI shows an explanation and a suggestion; nothing is applied silently.
4. `pctChange` with a base `≤ 0` or non-finite → `invalid_base`.
5. A series value at a slot without a bar → `null` (line break), no interpolation and no forward fill.
6. Pan, zoom, resize, prepending history **do not call** `resolveCommonBase` (it is called only when the anchor/set/interval changes or the revision of the base-slot bar changes).
7. If the revision of the base bar changes (history reconciliation), `ResolvedBase` is recomputed and the UI receives `comparisonChanged{reason:'base_revised'}`.

### Event Compare rules (details — ADR-0005)

| `timing` | Session −1 (base) | Session 0 (reacting) | Flags |
|---|---|---|---|
| `bmo` | `prevSession(date)` | `date` if it is a trading day, otherwise `nextSession(date)` | — |
| `amc` | `date` if it is a trading day, otherwise `prevSession(date)` | `nextSession(date)` | — |
| `dmh` | `prevSession(date)` | `date` (trading day only) | `mixedSession: true` (session 0 contains a pre-event part); `dmh` on a non-trading day → `Unalignable(timing_inconsistent)` |
| `unknown` | — | — | `Unalignable(timing_unknown)`; the marker is shown, but the event is not compared |

- Sessions `+k` come from the calendar (`nextSession` k times), **not** from received bars. No bar in session `+k` → point `null` and a visible `GapRecord`.
- No bar in session −1 → `Unalignable(base_missing)`, no fallback to an earlier close.
- Each event has its own base (the close of that event's session −1).
- Event Compare v0.1 works only on a `1day` `SeriesKey` (regardless of the main chart's interval).
- Each trajectory point keeps its actual `TradingDate` so the inspector can show real dates.

| ID | Invariant | Test |
|---|---|---|
| INV-RC-1 | `R_t = 100·(P_t/P_base − 1)`; base `≤0`/NaN → `invalid_base` | GV-RC-01, GV-RC-02 |
| INV-RC-2 | Normalized values are identical (tol 1e-9) before/after pan, zoom, resize, prepend | GV-RC-03 |
| INV-RC-3 | The common base is never taken from the future relative to the intent | GV-RC-04 |
| INV-RC-4 | No common base within policy → `NoCommonBase` with a suggestion, nothing applied | GV-RC-04 |
| INV-RC-5 | Interval change: `exact` keeps values at coinciding instants; `coarsened`/`unavailable` → status `needs_confirmation`, comparison is not silently recomputed | GV-RC-05 |
| INV-RC-6 | Comparison set: no duplicates, no primary, ≤ 2, same session/adjustment/currency | GV-RC-06 |
| INV-RC-7 | Compared events: same instrument, same type, strictly earlier than the selected one, no duplicates, ≤ 3 | GV-RC-07 |
| INV-RC-8 | `changeInstrument` atomically clears selected/compared events (they belong to the old instrument) | GV-RC-07 |
| INV-RC-9 | BMO/AMC/DMH/weekends/holidays are aligned according to the table above | GV-EV-01…06 |
| INV-RC-10 | `unknown` timing and a missing calendar → `Unalignable`, no invented time | GV-EV-07, GV-EV-08 |
| INV-RC-11 | A missing bar in the window → `null`; later points are still computed from the same base | GV-EV-09 |
| INV-RC-12 | `EventWindow`: integers, `from ≤ −1`, `to ≥ 0`, `to − from ≤ 60` | unit |
| INV-RC-13 | `ResearchSession.restore` applies the same invariants as commands (invalid → error, never a partial state) | GV-PS-02 |

---

## 5. Application (`src/application`)

Use cases are functions/small classes coordinating aggregates and ports. The generation guard, cancellation, step ordering and translation of domain events into SDK events live here.

| Use case | Input | Aggregates | Ports |
|---|---|---|---|
| `SetSeries` | `InstrumentRef, Interval` | RS.changeInstrument, new SeriesStore | History, Stream, Calendar |
| `ApplyHistory` | `HistoryBatch` (+generation) | SeriesStore.applyHistory | — |
| `ApplyObservation` | `PriceObservation` | SeriesStore.applyObservation | Scheduler (reconcile debounce) |
| `LoadVisibleRange` | viewport change | reads ChartView, CoverageMap | History |
| `ChangeTimeframe` | `Interval` | RS.changeInterval, ChartView | History |
| `PinAnchor` / `ClearAnchor` | `AnchorIntent` | RS.pinAnchor + `resolveCommonBase` | — |
| `CompareInstruments` | `InstrumentRef[]` | RS.setComparisonInstruments | History (for new series) |
| `SelectEvent` / `CompareEvents` | ids | RS.selectEvent / setComparedEvents + alignment | Events, History(1day), Calendar |
| `ReconcileHistory` | `KeyRange` | SeriesStore | History |
| `SaveResearch` (debounced on commit) | — | RS.state + ChartView viewport | Storage, Clock, Scheduler |
| `RestoreResearch` | snapshot / host intent | RS.restore, ChartView | Storage |
| `Destroy` | — | — | all: cancel/abort/unsubscribe |

### Ports (declared in `src/application/ports`, implemented by adapters)

```ts
interface HistoryPort   { load(key: SeriesKey, range: KeyRange, signal: AbortSignalLike): Promise<HistoryBatch> }
interface StreamPort    { subscribe(i: InstrumentRef, sink: (m: StreamMessage) => void): Lease }   // price | subscriptionStatus | connectionStatus
interface EventsPort    { list(i: InstrumentRef, type: 'earnings', range: DateRange, signal): Promise<EventRef[]> }
interface CalendarPort  { calendar(mic: string, range: DateRange, signal): Promise<CalendarSpec> }
interface ClockPort     { now(): UtcMillis }
interface SchedulerPort { setTimeout(fn, ms): Cancel; requestFrame(fn): Cancel }
interface StoragePort   { get(key): string | null; set(key, value): Result<void>; remove(key): void }   // quota/denied errors → Result
interface DiagnosticsPort { record(e: DiagnosticEvent): void }
interface TextMetricsPort { measure(text: string, font: FontToken): { width: number; ascent: number; descent: number } }   // for render-model, ADR-0010
interface Lease { release(): void }   // idempotent
type AbortSignalLike = { readonly aborted: boolean; addEventListener(type: 'abort', fn: () => void): void }
```

Ports are typed with domain VOs; provider DTOs never appear in ports. `AbortSignalLike` is a minimal structural type so the application layer does not require the DOM lib.

---

## 6. Presentation and persistence (supporting)

- `src/presentation/render-model`: pure functions `(ChartView, scales, SeriesReadModel | ReturnSeries[], theme tokens) → PlotPrimitive[]`. No DOM; portable. The Canvas adapter only draws primitives.
- Series are distinguishable not only by color: `PlotPrimitive.stroke ∈ {solid, dashed, dotted}` + marker shape + legend label (UXE-023).
- `src/persistence` (application level): `ResearchSnapshotV1` + `migrate(unknown) → Result<ResearchSnapshotLatest>` (pure functions) + `SnapshotRepository` on top of `StoragePort`. The snapshot schema is **not** the domain model: restore goes through `ResearchSession.restore`.
