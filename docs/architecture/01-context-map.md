# 01 · Context Map

Статус: **PROPOSED** (design-only, 2026-12-13). Требование: ТЗ §12.1, контракт §15.1. Один модульный TypeScript-проект; контекст — граница смысла и владения, а не пакет, сервис или папка.

## 1. Контексты

| # | Контекст | Тип | Отвечает на вопрос | Владеет (единственный владелец) | Не содержит |
|---|---|---|---|---|---|
| MD | **Market Data** | Core domain | «Что известно о цене инструмента и насколько это достоверно?» | `InstrumentRef`, `SeriesKey`, `Bar`, `BarKey`, `PriceObservation`, `SeriesStore`, `CoverageMap`, `GapRecord`, `SessionCalendar`, правила merge/dedupe/late/reconcile, final vs provisional | DTO Twelve Data, сокеты, UI, нормализацию доходностей |
| CH | **Charting** | Core domain (generic subdomain) | «Какая часть какой оси видна и куда она проецируется?» | `ChartView`, `Viewport`, `XDomain`, `TimeScale`, `PriceScale`, `CrosshairSelection`, `OverviewWindow`; правила zoom/pan/resize/autoscale/hit-test в доменных координатах | fetch, Canvas/DOM, persistence, доходности, события |
| RC | **Research & Comparison** | Core domain (differentiator) | «Что мы сравниваем, от какой базы и в каком окне?» | `ResearchSession`, `AnchorIntent`, `ResolvedBase`, `ComparisonSpec`, `EventRef`, `EventPrecision`, `EventWindow`, `SessionOffset`, `ReturnSeries`; нормализация, common base, event alignment, сопоставимость | пиксели, provider schema, UI state как аналитическая истина |
| DR | **Data Runtime / Integration** | Supporting (application + adapters) | «Как получить нужный диапазон и поток, не перепутав контексты запросов?» | `HistoryLoad`, `RequestGeneration`, `SubscriptionLease`, `TransportStatus`, `DataStatus`, reconnect/backoff, порты history/stream/events/calendar, anti-corruption adapters | Финансовую математику, ключи провайдера в браузере |
| HP | **Host / Presentation / Persistence** | Supporting (SDK, UI, adapters) | «Как Tide встраивается, рисуется и переживает перезагрузку?» | Public SDK (команды, семантические события), `RenderModel`, Canvas renderer, DOM interaction, `ResearchSnapshot` schema + миграции, storage adapter, theme, diagnostics | Авторитетные вычисления цены/доходности/anchor |

Generic subdomain: Charting — вычислительная геометрия осей, она ничего не знает о финансовом смысле значений. Differentiator: Research & Comparison — здесь живут обе отличительные функции (Fixed Anchor Compare и Event Compare), поэтому именно сюда идут главные инварианты и golden-тесты.

## 2. Карта связей

```mermaid
flowchart LR
  subgraph EXT["Внешние системы"]
    TD["Twelve Data REST/WS<br/>(provider)"]
    FX["Local fixtures<br/>(Demo Data)"]
    HOST["Host application<br/>(playground)"]
    STO["Browser storage"]
  end

  subgraph DR["Data Runtime / Integration (supporting)"]
    ACL_TD["ACL: twelve-data adapter<br/>(server, loopback)"]
    WIRE["Published Language:<br/>wire contracts v1 (JSON)"]
    ACL_HTTP["ACL: http/ws client adapter"]
    ACL_FX["fixture adapter"]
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

### Отношения (DDD-паттерны)

| Upstream → Downstream | Паттерн | Что передаётся | Правило |
|---|---|---|---|
| Twelve Data → DR | **Anticorruption Layer** (server adapter) | `/time_series`, `/quotes/price`, `/earnings` DTO | DTO никогда не пересекает ACL. Строки-числа, `datetime` exchange-local, `Pre Market/After Hours/Time Not Supplied` переводятся в wire contract. Ключ — только в env процесса сервера. |
| DR server → DR browser | **Published Language** (`contracts/wire`, versioned JSON) | `HistoryResponseV1`, `StreamMessageV1`, `EventRecordV1`, `CalendarV1` | Язык-нейтрально (JSON + единицы в имени поля), пригоден для Dart. Browser ACL переводит wire → domain value objects с валидацией. |
| Fixtures → DR | Adapter, тот же порт | те же domain types | Fixture-адаптер и provider-адаптер взаимозаменяемы через один порт; домен не знает, кто источник (`source` — данные provenance, не ветка логики). |
| MD → RC | **Customer/Supplier**, MD публикует **Open Host** (`market-data/index.ts`) | `SeriesReadModel` (immutable), `SessionCalendar`, `CoverageMap` | RC читает только публичный контракт MD; никогда не мутирует `SeriesStore`; не импортирует внутренние файлы MD. |
| MD → CH | **Conformist** | `SeriesReadModel` для visible slice / autoscale | CH принимает модель MD как есть; CH не знает о provisional-семантике кроме флага для отображения. |
| RC ↔ CH | **Separate Ways** | — | Прямых импортов нет в обе стороны. Application/presentation соединяют `ReturnSeries` (RC) и `Scale` (CH). ChartView не может изменить anchor; ResearchSession не знает пикселей. |
| Application → SDK → Host | **Open Host Service** | команды `createTide…destroy`, события `anchorChanged`, `eventSelected`… | Host не видит внутренних структур; playground импортирует только публичные entry points SDK. |
| Shared Kernel | **Shared Kernel** (минимальный) | `UtcMillis`, `TradingDate`, `DurationMs`, `Percent`, `PercentagePoints`, `Result/DomainError`, finite-number guards | Только стабильные примитивы. Никаких `utils`/`common` свалок. Изменение — через ADR. |

## 3. Владение данными

| Данные | Владелец | Где живёт | Персистится? | Кто читает |
|---|---|---|---|---|
| Бары, observations, coverage, gaps | MD `SeriesStore` (на `SeriesKey`) | RAM, замыкание экземпляра runtime | Нет (только re-fetchable) | CH, RC — через read model |
| Торговый календарь | MD `SessionCalendar` (данные из `CalendarPort`) | RAM | Нет | MD (бакеты), RC (alignment) |
| События (earnings) | RC `EventRef` (данные из `EventsPort` или `setEvents`) | RAM | Только ID выбранных | RC, presentation (маркеры) |
| Anchor intent, режим сравнения, набор сравнения, выбранные события, окно события | RC `ResearchSession` | RAM | **Да** (snapshot) | application, SDK events |
| Visible range / follow-live, chart type, scale mode | CH `ChartView` | RAM | **Да** (snapshot, в доменных координатах) | presentation |
| Hover / crosshair | CH (эфемерно) | RAM | Нет | presentation |
| Transport/data status, generations, leases | DR runtime | RAM | Нет | SDK status events, diagnostics |
| Snapshot JSON | HP persistence | `StoragePort` (localStorage в браузере) | Да, versioned, scoped | application `RestoreResearch` |
| API key Twelve Data | server process env | Только Node-процесс на loopback | Никогда в браузере | только ACL_TD |

## 4. Командные потоки (ключевые)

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
  UC->>RS: pinAnchor(intent)  // валидация intent, атомарно
  RS-->>UC: AnchorPinned | DomainError
  UC->>MD: readModel(primary), readModel(comparison…)
  UC->>NB: resolveCommonBase(intent, series[], policy)
  NB-->>UC: ResolvedBase | NoCommonBase(reason, suggestion)
  UC->>P: project ReturnSeries (no recalculation in UI)
  UC-->>SDK: anchorChanged, comparisonChanged
  Note over RS,NB: pan/zoom/resize/prepend не вызывают ни один из этих шагов
```

### 4.2 ApplyHistory / ApplyObservation (stale-safe)

```mermaid
sequenceDiagram
  participant RT as Runtime loader
  participant PORT as HistoryPort (fixture | http)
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

### 4.3 ChangeTimeframe (семантика anchor сохраняется или объясняется)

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
    UC-->>U: comparison status = needs_confirmation + объяснение (без молчаливого пересчёта)
  end
```

### 4.4 CompareEvents

1. `SelectEvent(eventId)` → RS проверяет, что событие принадлежит текущему инструменту.
2. `CompareEvents(eventIds[])` → RS атомарно проверяет: тот же инструмент, тот же тип, строго раньше выбранного, без дубликатов, ≤ 3.
3. Application запрашивает daily `SeriesKey` того же инструмента (независимо от текущего interval графика) и `SessionCalendar`.
4. `alignEvent(event, calendar)` → `EventAlignment | Unalignable(reason)`; `eventTrajectory(alignment, dailyBars, window)` → `ReturnSeries` по `SessionOffset`.
5. Presentation строит compact preview и full comparison chart из одних и тех же `ReturnSeries`.

## 5. Почему именно так (компромиссы)

- **Три доменных контекста, а не один `core/`**: у Market Data, Charting и Research разные «вопросы» и разные причины меняться (provider semantics vs геометрия vs аналитическая методология). Отдельное владение позволяет сказать, где живёт каждый инвариант, и проверить это статически. Цена — публичные `index.ts` и правила импортов.
- **RC и CH не знают друг о друге**: именно это гарантирует главный продуктовый инвариант «viewport — представление, anchor — смысл» (UXE-002, GAP-001). Связка — в application/presentation.
- **Data Runtime — не доменный контекст**: в нём нет собственных финансовых правил; это оркестрация и ACL (контракт §15.1: «no fabricated bounded context per component»).
- **Фальсификация** (контракт §15.4): если разделение MD/CH/RC даёт boilerplate без единого статически проверяемого правила — упростить физическую структуру, сохранив владение инвариантами и inward-правило.
