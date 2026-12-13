# 01 · Context Map

Status: **PROPOSED** (design-only, 2026-12-13). Requirement: spec §12.1, contract §15.1. One modular TypeScript project; a context is a boundary of meaning and ownership, not a package, service or folder.

## 1. Contexts

| # | Context | Type | Question it answers | Owns (single owner) | Does not contain |
|---|---|---|---|---|---|
| MD | **Market Data** | Core domain | "What is known about the instrument's price, and how reliable is it?" | `InstrumentRef`, `SeriesKey`, `Bar`, `BarKey`, `PriceObservation`, `SeriesStore`, `CoverageMap`, `GapRecord`, `SessionCalendar`, merge/dedupe/late/reconcile rules, final vs provisional | Twelve Data DTOs, sockets, UI, return normalization |
| CH | **Charting** | Core domain (generic subdomain) | "Which part of which axis is visible, and where does it project?" | `ChartView`, `Viewport`, `XDomain`, `TimeScale`, `PriceScale`, `CrosshairSelection`, `OverviewWindow`; zoom/pan/resize/autoscale/hit-test rules in domain coordinates | fetch, Canvas/DOM, persistence, returns, events |
| RC | **Research & Comparison** | Core domain (differentiator) | "What are we comparing, from which base, over which window?" | `ResearchSession`, `AnchorIntent`, `ResolvedBase`, `ComparisonSpec`, `EventRef`, `EventPrecision`, `EventWindow`, `SessionOffset`, `ReturnSeries`; normalization, common base, event alignment, comparability | pixels, provider schema, UI state as analytical truth |
| DR | **Data Runtime / Integration** | Supporting (application + adapters) | "How do we fetch the required range and stream without mixing up request contexts?" | `HistoryLoad`, `RequestGeneration`, `SubscriptionLease`, `TransportStatus`, `DataStatus`, reconnect/backoff, history/stream/events/calendar ports, anti-corruption adapters | Financial math, provider keys in the browser |
| HP | **Host / Presentation / Persistence** | Supporting (SDK, UI, adapters) | "How is Tide embedded, drawn, and how does it survive a reload?" | Public SDK (commands, semantic events), `RenderModel`, Canvas renderer, DOM interaction, `ResearchSnapshot` schema + migrations, storage adapter, theme, diagnostics | Authoritative price/return/anchor calculations |

Generic subdomain: Charting is computational axis geometry; it knows nothing about the financial meaning of values. Differentiator: Research & Comparison hosts both distinctive features (Fixed Anchor Compare and Event Compare), so the main invariants and golden tests live there.

## 2. Relationship map

```mermaid
flowchart LR
  subgraph EXT["External systems"]
    TD["Twelve Data REST/WS<br/>(provider)"]
    FX["Host manual ingestion<br/>(setHistory / pushLiveUpdate)"]
    HOST["Host application<br/>(playground)"]
    STO["Browser storage"]
  end

  subgraph DR["Data Runtime / Integration (supporting)"]
    ACL_TD["ACL: twelve-data adapter<br/>(server, loopback)"]
    WIRE["Published Language:<br/>wire contracts v1 (JSON)"]
    ACL_HTTP["ACL: http/ws client adapter"]
    ACL_FX["manual ingestion path<br/>(+ test stubs in tests only)"]
    RT["Runtime services:<br/>loader · generation · leases · reconnect"]
  end

  subgraph CORE["Domain core (pure TS, ES-only)"]
    SK["Shared Kernel<br/>UtcMillis · TradingDate · Percent · DomainError"]
    MD["Market Data"]
    CH["Charting"]
    RC["Research & Comparison"]
  end

  subgraph HP["Host / Presentation / Persistence (supporting)"]
    APP["Application: use cases + ports"]
    SDK["SDK = composition root<br/>Open Host Service"]
    PRES["Presentation: RenderModel projection"]
    CANVAS["Canvas renderer + DOM input adapters"]
    PERS["Snapshot schema + migrations<br/>+ storage adapter"]
  end

  TD -->|"provider DTO"| ACL_TD -->|"translate"| WIRE
  WIRE --> ACL_HTTP -->|"domain types"| RT
  FX --> ACL_FX -->|"domain types"| RT
  RT -->|"commands via app"| APP
  APP --> MD
  APP --> CH
  APP --> RC
  MD -. "OHS: read-only SeriesReadModel,<br/>SessionCalendar" .-> RC
  MD -. "OHS: read-only SeriesReadModel" .-> CH
  CH --- SK
  MD --- SK
  RC --- SK
  APP --> PRES --> CANVAS
  APP --> PERS --> STO
  SDK --> APP
  HOST -->|"public API only"| SDK
  SDK -->|"semantic events"| HOST
```

### Relationships (DDD patterns)

| Upstream → Downstream | Pattern | What is passed | Rule |
|---|---|---|---|
| Twelve Data → DR | **Anticorruption Layer** (server adapter) | `/time_series`, `/quotes/price`, `/earnings` DTOs | DTOs never cross the ACL. Numeric strings, exchange-local `datetime`, `Pre Market/After Hours/Time Not Supplied` are translated into the wire contract. The key lives only in the server process env. |
| DR server → DR browser | **Published Language** (`contracts/wire`, versioned JSON) | `HistoryResponseV1`, `StreamMessageV1`, `EventRecordV1`, `CalendarV1` | Language-neutral (JSON + units in field names), usable from Dart. The browser ACL translates wire → domain value objects with validation. |
| Host manual ingestion / test stubs → DR | Same ports / same domain types | domain types | Twelve Data is the only product source (ADR-0011). Replaceability is proven by a provider-shaped stub (tests) and by host manual ingestion; the domain does not know the source (`source` is provenance data, not a logic branch). |
| MD → RC | **Customer/Supplier**, MD publishes an **Open Host** (`market-data/index.ts`) | `SeriesReadModel` (immutable), `SessionCalendar`, `CoverageMap` | RC reads only MD's public contract; it never mutates `SeriesStore` and never imports MD's internal files. |
| MD → CH | **Conformist** | `SeriesReadModel` for the visible slice / autoscale | CH takes MD's model as is; CH knows nothing about provisional semantics beyond a display flag. |
| RC ↔ CH | **Separate Ways** | — | No direct imports in either direction. Application/presentation connect `ReturnSeries` (RC) and `Scale` (CH). ChartView cannot change the anchor; ResearchSession knows no pixels. |
| Application → SDK → Host | **Open Host Service** | commands `createTide…destroy`, events `anchorChanged`, `eventSelected`… | The host never sees internal structures; the playground imports only public SDK entry points. |
| Shared Kernel | **Shared Kernel** (minimal) | `UtcMillis`, `TradingDate`, `DurationMs`, `Percent`, `PercentagePoints`, `Result/DomainError`, finite-number guards | Stable primitives only. No `utils`/`common` dumping ground. Changes go through an ADR. |

## 3. Data ownership

| Data | Owner | Where it lives | Persisted? | Who reads it |
|---|---|---|---|---|
| Bars, observations, coverage, gaps | MD `SeriesStore` (per `SeriesKey`) | RAM, closure of the runtime instance | No (re-fetchable only) | CH, RC — via read model |
| Trading calendar | MD `SessionCalendar` (data from `CalendarPort`) | RAM | No | MD (buckets), RC (alignment) |
| Events (earnings) | RC `EventRef` (data from `EventsPort` or `setEvents`) | RAM | Selected IDs only | RC, presentation (markers) |
| Anchor intent, comparison mode, comparison set, selected events, event window | RC `ResearchSession` | RAM | **Yes** (snapshot) | application, SDK events |
| Visible range / follow-live, chart type, scale mode | CH `ChartView` | RAM | **Yes** (snapshot, in domain coordinates) | presentation |
| Hover / crosshair | CH (ephemeral) | RAM | No | presentation |
| Transport/data status, generations, leases | DR runtime | RAM | No | SDK status events, diagnostics |
| Snapshot JSON | HP persistence | `StoragePort` (localStorage in the browser) | Yes, versioned, scoped | application `RestoreResearch` |
| Twelve Data API key | server process env | Only the Node process on loopback | Never in the browser | ACL_TD only |

## 4. Command flows (key ones)

### 4.1 PinAnchor → Compare instruments

```mermaid
sequenceDiagram
  participant U as User / Host
  participant SDK as SDK facade
  participant UC as PinAnchor / CompareInstruments (application)
  participant RS as ResearchSession (RC)
  participant MD as SeriesReadModel (MD)
  participant NB as resolveCommonBase (RC service)
  participant P as Presentation
  U->>SDK: setAnchor({at: TradingDate|UtcMillis, field:"close"})
  SDK->>UC: PinAnchor(cmd)
  UC->>RS: pinAnchor(intent)  // intent validation, atomic
  RS-->>UC: AnchorPinned | DomainError
  UC->>MD: readModel(primary), readModel(comparison…)
  UC->>NB: resolveCommonBase(intent, series[], policy)
  NB-->>UC: ResolvedBase | NoCommonBase(reason, suggestion)
  UC->>P: project ReturnSeries (no recalculation in UI)
  UC-->>SDK: anchorChanged, comparisonChanged
  Note over RS,NB: pan/zoom/resize/prepend trigger none of these steps
```

### 4.2 ApplyHistory / ApplyObservation (stale-safe)

```mermaid
sequenceDiagram
  participant RT as Runtime loader
  participant PORT as HistoryPort (http | test stub)
  participant UC as ApplyHistory (application)
  participant ST as SeriesStore (MD)
  RT->>RT: gen = generation.next(context)
  RT->>PORT: load(seriesKey, range, signal)
  PORT-->>RT: HistoryBatch (translated by ACL)
  RT->>RT: if gen != generation.current(context) → drop (stale)
  RT->>UC: ApplyHistory(seriesKey, batch)
  UC->>ST: applyHistory(batch)
  ST-->>UC: MergeResult{inserted, replaced, unchanged, provisionalFinalized, coverageChanged}
  UC-->>RT: CoverageChanged → re-plan missing ranges
```

### 4.3 ChangeTimeframe (anchor semantics are preserved or explained)

```mermaid
sequenceDiagram
  participant U as User
  participant UC as ChangeTimeframe
  participant RS as ResearchSession
  participant CV as ChartView
  U->>UC: setTimeframe("1h")
  UC->>RS: changeInterval("1h", calendar)
  RS-->>UC: AnchorRepresentation = exact | coarsened(explanation, suggestion) | unavailable
  alt exact
    UC->>CV: keepTimeRange (same instants)
  else coarsened / unavailable
    UC-->>U: comparison status = needs_confirmation + explanation (no silent recalculation)
  end
```

### 4.4 CompareEvents

1. `SelectEvent(eventId)` → RS checks that the event belongs to the current instrument.
2. `CompareEvents(eventIds[])` → RS atomically checks: same instrument, same type, strictly earlier than the selected event, no duplicates, ≤ 3.
3. The application requests the daily `SeriesKey` of the same instrument (regardless of the chart's current interval) and the `SessionCalendar`.
4. `alignEvent(event, calendar)` → `EventAlignment | Unalignable(reason)`; `eventTrajectory(alignment, dailyBars, window)` → `ReturnSeries` over `SessionOffset`.
5. Presentation builds the compact preview and the full comparison chart from the same `ReturnSeries`.

## 5. Why this shape (tradeoffs)

- **Three domain contexts instead of one `core/`**: Market Data, Charting and Research answer different questions and change for different reasons (provider semantics vs geometry vs analytical methodology). Separate ownership lets us say where every invariant lives and check it statically. Cost: public `index.ts` files and import rules.
- **RC and CH do not know each other**: this is exactly what guarantees the main product invariant "the viewport is presentation, the anchor is meaning" (UXE-002, GAP-001). The link lives in application/presentation.
- **Data Runtime is not a domain context**: it has no financial rules of its own; it is orchestration and ACL (contract §15.1: "no fabricated bounded context per component").
- **Falsification** (contract §15.4): if the MD/CH/RC split adds boilerplate without a single statically checked rule, simplify the physical structure while keeping invariant ownership and the inward dependency rule.
