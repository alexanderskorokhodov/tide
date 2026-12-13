# 06 · Gap analysis: current `src/` → target architecture

Snapshot: 2026-12-13, branch `prototype/local-v0.1`, code of the neighbouring implementation session (`src/core`, `src/data`, `src/render`, `src/persistence`, `src/sdk`, `src/interaction`) as it was before that session's follow-up changes. This is **a reading of the code, not test results**: nothing was run and no code was changed to produce this document.

## What already matches the design (keep it)

| Where | What is good |
|---|---|
| `core/events.ts · alignEvent` | The BMO/AMC/DMH table matches ADR-0005; DMH on a non-trading day is rejected (the design adopted this rule); unknown → refusal with an explanation |
| `core/normalize.ts · resolveAnchor` | Anchor representability via exact close-instant match is exactly `AnchorRepresentation` from ADR-0004; an explanation instead of a silent recalculation |
| `core/normalize.ts · commonBase` | Never looks forward; checks for a positive base |
| `core/types.ts` | `volume: null` = unknown; `PriceObservation` is not a candle; two status axes transport/data |
| `core/series.ts` | Official bars are never downgraded to provisional; observation deduplication |
| `persistence/store.ts` | `KeyValueStorage` as a port, `parseSnapshot` with fallback |
| `data/source.ts` | Provider-neutral interface, `AbortSignal`, typed `DataError` |

## Gaps (by priority)

| # | Risk | Now | Target | Reference |
|---|---|---|---|---|
| G1 | **High** — acceptance gate | No `test:architecture`, `tsconfig.domain.json` or negative fixtures; root tsconfig: `types: ["node"]` + `DOM` for everything | TS-API checker driven by `boundaries.json`; ES-only domain project | ADR-0008, 04 §4 |
| G2 | **High** — DDD "in name only" | Flat `core/` mixes MD (series, calendar, timeframes), CH (timeScale, priceScale, timeTicks), RC (normalize, events) and the persistence schema (`snapshot.ts`) | `domain/{shared,market-data,charting,research}` with public `index.ts`; `snapshot.ts` → `application/persistence` | ADR-0001, 01 |
| G3 | **High** — time | `Bar.t: number` means either UTC ms or a `Date.UTC(y,m,d)` date key — distinguished only by a comment | `BarKey` union or branded `UtcMillis`/`TradingDate`; at minimum brands, so the compiler catches mixing | ADR-0003 |
| G4 | **High** — portability | `core/time.ts` calls `Intl.DateTimeFormat` (platform tz database inside the core); `localDateKey(utcMs, tz)` is used in `normalize`/`timeframes` | `SessionCalendar` from precomputed `openUtcMs/closeUtcMs`; `sessionOf(t)` instead of tz conversion; `Intl` only in the calendar-generator adapter and presentation formatters | ADR-0003, R-04 |
| G5 | Medium | `commonBase(…, maxBack = 10)` — an implicit base shift up to 10 bars back | `CommonBasePolicy.maxLookbackSlots`, default 0, actual date shown, a shift requires a user action | ADR-0004, GV-RC-04 |
| G6 | Medium | `SeriesStore(symbol: string, interval)` | `SeriesKey` (InstrumentRef with MIC/currency + session + adjustment + source) | 03 §2 |
| G7 | Medium | `mergeHistory(bars, official = true)` — finality as a call flag; `earliestReached` and diagnostics counters are public mutable fields of the aggregate | `Bar.finality`; `CoverageMap` in the read model; diagnostics via `DiagnosticsPort`/MergeResult | ADR-0006 |
| G8 | Medium | `core/timeTicks.ts` uses `zonedParts` (Intl) | Tick selection in `presentation/render-model` with a `Formatter`/calendar as input | ADR-0010 |
| G9 | Medium | `data/source.ts` and `data/fixtureSource.ts` live in one module together with the port types | `application/ports` (interfaces) + adapters (implementation). Since ADR-0011 `fixtureSource.ts` is deleted; Twelve Data is the only product adapter | ADR-0002, ADR-0011 |
| G10 | Low | `MarketEvent.symbol: string` | `EventRef.instrument: InstrumentRef` | 02 |
| G11 | Low | `package.json`: no `test:architecture` script, no separate typecheck | see 04 §4 | ADR-0008 |
| G12 | Check | Playground and server were still empty — rules R-08/R-09 should be in place before they are filled in | `playground` → only the `src/sdk/*.ts` entries; `server` → only `contracts/wire` | 04 |

## Recommended migration order (without losing what already works)

1. **Gate first, then move** (spec §17.1): add the `boundaries.json` checker and `tsconfig.domain.json`; the first run is expected to be red — that is the baseline of violations.
2. Mechanically move `core/*` files into contexts (a `git mv` equivalent, no commit), add `index.ts`, fix imports. No logic changes.
3. Introduce branded `UtcMillis`/`TradingDate` and `SessionCalendar.fromSpec` (G3, G4) — the riskiest change; run golden GV-EV/GV-MD with `TZ=UTC` and `TZ=Asia/Tokyo`.
4. `CommonBasePolicy` (G5), `SeriesKey` (G6), finality/coverage (G7).
5. Wire the golden JSON from `docs/architecture/golden/` into `tests/domain`.
6. Only after a green `typecheck && test && test:architecture` — UI integration (spec §12.1: "then write domain tests and integrate the UI").

## Open questions for the owner

- Is the `maxLookbackSlots > 0` mode needed in the v0.1 UI (a "use <date>" button), or is an explanation enough? The design assumes a button.
- Currency mismatch in Fixed Anchor: v0.1 rejects it; the alternative is a `local_return` mode with an explicit label (MET-011).
