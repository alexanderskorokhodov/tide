# 03 · Tactical Domain Model, инварианты, use cases и порты

Статус: **PROPOSED**. Сигнатуры — проектный контракт, не существующий код. Каждому инварианту назначен **один владелец** и **golden/behaviour тест** (см. [05-golden-vectors](05-golden-vectors.md)). Формулы не дублируются в Canvas, UI, SDK callbacks или адаптерах.

Стиль: plain types + маленькие классы там, где нужна граница консистентности (`SeriesStore`, `ResearchSession`, `ChartView`). Никакого наследования, ORM, repository-на-сущность, CQRS или event sourcing. Ошибки — `Result<T, DomainError>`, не исключения (исключение = баг).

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
tradingDate(s: string): Result<TradingDate>      // строгий YYYY-MM-DD, реальная дата
compareTradingDate(a, b): -1 | 0 | 1             // лексикографически = хронологически
positiveFinite(n: number): Result<number>
```

| ID | Инвариант | Тест |
|---|---|---|
| INV-SK-1 | `TradingDate` и `UtcMillis` несовместимы на уровне типов (присваивание — compile error) | `tests/architecture/type-brands.test-d.ts` (negative type test) |
| INV-SK-2 | Конструкторы VO отклоняют NaN/±Inf/нецелые ms/`2026-02-30` | GV-SK-01 |

---

## 2. Market Data (`src/domain/market-data`)

### Value objects

```ts
interface InstrumentRef { symbol: string; mic: string; currency: string; assetType: 'equity'|'etf'|'index'|'crypto'|'fx'|'other' }
type Interval = '1min'|'5min'|'15min'|'1h'|'1day'|'1week';
interface SeriesKey { instrument: InstrumentRef; interval: Interval; session: 'regular'|'extended'; adjustment: 'splits'|'none'|'all'; sourceId: string }
seriesKeyId(k: SeriesKey): string               // канонический стабильный string id
type BarKey = { kind: 'intraday'; open: UtcMillis } | { kind: 'dated'; date: TradingDate };
interface Bar { key: BarKey; open: number; high: number; low: number; close: number; volume: number | null; finality: 'final'|'provisional' }
interface PriceObservation { instrument: InstrumentRef; price: number; observedAt: UtcMillis; dayVolume: number | null }
interface HistoryBatch { seriesKey: SeriesKey; requested: KeyRange; covered: KeyRange | null; bars: readonly Bar[]; fetchedAt: UtcMillis; provenance: Provenance }

class SessionCalendar {                          // immutable, построен из CalendarV1 данных
  static fromSpec(spec: CalendarSpec): Result<SessionCalendar>   // zoneId + список сессий/праздников на диапазон
  session(d: TradingDate): { open: UtcMillis; close: UtcMillis; early: boolean } | null
  isTradingDay(d): boolean
  nextSession(d): TradingDate | null             // строго после d
  prevSession(d): TradingDate | null             // строго до d
  sessionOf(t: UtcMillis): TradingDate | null    // в какой сессии лежит момент
  coverage(): { from: TradingDate; to: TradingDate }   // вне — 'outside_calendar_range'
}
bucketOf(t: UtcMillis, interval, cal): BarKey | null   // null = вне сессии
```

`SessionCalendar` **не вызывает** `Intl`/tz-базу: моменты open/close каждой сессии приходят готовыми из `CalendarPort` (адаптер может использовать `Intl`, домен — нет). См. ADR-0003.

### Aggregate `SeriesStore` (по одному на `SeriesKey`)

```ts
class SeriesStore {
  constructor(key: SeriesKey, calendar: SessionCalendar, policy: MergePolicy)
  applyHistory(batch: HistoryBatch): Result<MergeResult>
  applyObservation(obs: PriceObservation, arrivalSeq: number): ObservationOutcome
  markStreamGap(from: UtcMillis, to: UtcMillis): GapRecord
  read(): SeriesReadModel                        // immutable, кешируется по revision
}
type ObservationOutcome =
  | { kind: 'formingUpdated' | 'formingOpened'; revision: number }
  | { kind: 'duplicateIgnored' }
  | { kind: 'staleNeedsReconcile'; range: KeyRange }      // старше forming bar
  | { kind: 'outsideSession' }
  | { kind: 'rejected'; error: DomainError };
interface MergeResult { inserted: number; replaced: number; unchanged: number; provisionalFinalized: number; coverageChanged: boolean; revision: number }
```

| ID | Инвариант | Тест |
|---|---|---|
| INV-MD-1 | Внутри `SeriesStore` бары строго упорядочены и уникальны по `BarKey` | GV-MD-01 (повторный snapshot) |
| INV-MD-2 | Повторное применение того же `HistoryBatch` идемпотентно: `inserted=0`, `replaced=0`, число баров не растёт | GV-MD-01 |
| INV-MD-3 | Final-бар из истории заменяет provisional с тем же ключом; provisional никогда не заменяет final | GV-MD-02 |
| INV-MD-4 | Observation меняет только provisional-бар своего бакета: `high=max`, `low=min`, `open` = цена с наименьшим `observedAt` (tie → наименьший `arrivalSeq`), `close` = цена с наибольшим `observedAt` (tie → наибольший `arrivalSeq`) — локальное правило, **не** порядок биржи | GV-MD-03 |
| INV-MD-5 | Observation, чей бакет final или старше `policy.lateWindowBuckets` от forming bar, не изменяет бары → `staleNeedsReconcile(range)` | GV-MD-02, GV-MD-04 |
| INV-MD-6 | Идентичный observation (`observedAt`, `price`) повторно → `duplicateIgnored`; одинаковый timestamp с другой ценой **не** считается дубликатом | GV-MD-03 |
| INV-MD-7 | `volume` provisional-бара = `null`; `dayVolume` никогда не суммируется в bar volume | GV-MD-03 |
| INV-MD-8 | Пропуск по календарю → `GapRecord`, без фиктивных свечей и нулевых объёмов; закрытая биржа (не торговый день) — **не** gap | GV-MD-05 |
| INV-MD-9 | Бар с нарушением OHLC-согласованности или нефинитной/неположительной ценой отклоняется (`invalid_bar`) и не попадает в store | GV-MD-06 |
| INV-MD-10 | Батч с чужим `SeriesKey` отклоняется (`series_key_mismatch`) | GV-MD-06 |
| INV-MD-11 | `revision` монотонно растёт при любом изменении; read model — новый объект на ревизию | unit |
| INV-MD-12 | Прибавление истории слева (prepend) не меняет значения существующих баров | GV-RC-03 |

---

## 3. Charting (`src/domain/charting`)

```ts
// Персистируемая форма (snapshot): доменные ключи, без индексов и пикселей
type Viewport = { mode: 'range'; from: XValue; to: XValue } | { mode: 'followLive'; spanSlots: number; rightOffsetSlots: number };
type XValue = { domain: 'time'; key: BarKey } | { domain: 'sessionOffset'; k: number };
// Рабочая форма внутри ChartView: левый край привязан к доменному ключу + дробная часть слота.
// p (позиция в слотах) = index(leftKey) + leftFraction + px / barSpacing;  barSpacing = width / spanSlots
interface ViewWindow { leftKey: XValue; leftFraction: number /* [0,1) */; spanSlots: number /* float */ }
class ChartView {
  constructor(init: { viewport: Viewport; chartType: 'candles'|'line'; priceScaleMode: 'auto'|'manual'; size: { width: number; height: number } })
  zoomAt(anchorX: XValue, factor: number, slots: SlotIndex): ChartView      // доменная точка под курсором фиксирована
  panBy(slotsDelta: number, slots: SlotIndex): ChartView
  resize(size): ChartView                                                     // viewport не меняется
  reset(home: Viewport): ChartView
  setChartType / setPriceScaleMode / followLive / stopFollow
}
interface SlotIndex { /* упорядоченные X-слоты текущего ряда; строится из SeriesReadModel либо из SessionOffset */ }
timeScale(view: ChartView, slots: SlotIndex): { toPx(x: XValue): number; fromPx(px: number): XValue }
autoscale(visibleValues: Iterable<{ low: number; high: number }>, padding: number): { min: number; max: number }
hitTest(px, py, scales, primitivesIndex): CrosshairSelection
```

| ID | Инвариант | Тест |
|---|---|---|
| INV-CH-1 | `Viewport` выражен в доменных координатах; ни индексы массива, ни пиксели не сохраняются | type + snapshot schema test |
| INV-CH-2 | `zoomAt` сохраняет доменную точку под курсором (|Δpx| ≤ 0.5) | GV-CH-01 |
| INV-CH-3 | `resize` сохраняет `from/to` viewport; меняется только плотность | GV-CH-02 |
| INV-CH-4 | Prepend истории не меняет `from/to` viewport (индексы в SlotIndex меняются, домены — нет) | GV-CH-03 |
| INV-CH-5 | Span ограничен: `minSlots ≤ span ≤ maxSlots`; zoom за пределы — clamp, не ошибка | unit |
| INV-CH-6 | Autoscale учитывает только видимые значения; пустой видимый срез → предыдущий масштаб | unit |
| INV-CH-7 | `ChartView` не импортирует и не изменяет RC (статически: правило R-04) | test:architecture |

---

## 4. Research & Comparison (`src/domain/research`)

### Aggregate `ResearchSession`

```ts
class ResearchSession {
  static create(init: { instrument: InstrumentRef; interval: Interval }): ResearchSession
  static restore(state: ResearchState): Result<ResearchSession>     // те же проверки, что и команды
  changeInstrument(i: InstrumentRef): Change                       // очищает event-выбор; anchor intent сохраняется
  changeInterval(i: Interval, cal: SessionCalendar): Change & { anchor: AnchorRepresentation }
  pinAnchor(intent: AnchorIntent): Result<Change>
  clearAnchor(): Change
  setComparisonInstruments(list: InstrumentRef[]): Result<Change>
  setMode(m: ResearchMode): Result<Change>
  selectEvent(e: EventRef | null): Result<Change>
  setComparedEvents(selected: EventRef, previous: EventRef[]): Result<Change>
  setEventWindow(w: EventWindow): Result<Change>
  state(): ResearchState                                            // сериализуемое, без баров
}
type Change = { session: ResearchSession; events: ResearchDomainEvent[] }
```

### Domain services (чистые функции)

```ts
pctChange(value: number, base: number): Result<Percent>                              // 100*(value/base-1); base>0, finite
returnDifference(a: Percent|null, b: Percent|null): PercentagePoints | null
resolveCommonBase(intent: AnchorIntent, series: SeriesReadModel[], cal, policy): Result<ResolvedBase, NoCommonBase>
normalizeSeries(series: SeriesReadModel, base: ResolvedBase): ReturnSeries           // null для пропусков
anchorRepresentation(intent: AnchorIntent, newInterval: Interval, cal): AnchorRepresentation
checkComparable(a: SeriesKey, b: SeriesKey): Result<void>                             // session, adjustment, currency
alignEvent(e: EventRef, cal: SessionCalendar): Result<EventAlignment, Unalignable>
eventTrajectory(al: EventAlignment, daily: SeriesReadModel, w: EventWindow, cal): Result<EventTrajectory, Unalignable>
reactionSummary(traj: EventTrajectory): { change0: Percent|null; changeTo: Percent|null; window: EventWindow }
previousEvents(all: EventRef[], selected: EventRef): EventRef[]                       // тот же инструмент и тип, строго раньше
```

### Правила Fixed Anchor (детали — ADR-0004)

1. `AnchorIntent` = **close** выбранного завершённого бара: для `1day` — close торговой даты `D`; для intraday — close бара, открытого в `t`.
2. `resolveCommonBase`: кандидат = последний ключ `≤ intent` (в календарных слотах), на котором **все** ряды имеют валидный final или provisional-бар; поиск назад не далее `policy.maxLookbackSlots` (по умолчанию 0). Вперёд — никогда.
3. Если кандидата нет → `NoCommonBase{ reason: 'missing_in', series, suggestion?: nearestEarlierCommonKey }` — UI показывает объяснение и предложение; ничего не применяется молча.
4. `pctChange` для базы `≤ 0` или нефинитной → `invalid_base`.
5. Значение ряда в слоте без бара → `null` (разрыв линии), без интерполяции и forward-fill.
6. Pan, zoom, resize, prepend истории **не вызывают** `resolveCommonBase` (вызывается только при изменении anchor/набора/interval/ревизии баров в слоте базы).
7. Если ревизия бара базы изменилась (сверка истории) — `ResolvedBase` пересчитывается, UI получает `comparisonChanged{reason:'base_revised'}`.

### Правила Event Compare (детали — ADR-0005)

| `timing` | Сессия −1 (база) | Сессия 0 (реагирующая) | Флаги |
|---|---|---|---|
| `bmo` | `prevSession(date)` | `date`, если торговый день, иначе `nextSession(date)` | — |
| `amc` | `date`, если торговый день, иначе `prevSession(date)` | `nextSession(date)` | — |
| `dmh` | `prevSession(date)` | `date` (только торговый день) | `mixedSession: true` (сессия 0 содержит до-событийную часть); `dmh` в неторговый день → `Unalignable(timing_inconsistent)` |
| `unknown` | — | — | `Unalignable(timing_unknown)`; маркер показывается, в сравнение не входит |

- Сессии `+k` берутся из календаря (`nextSession` k раз), **не** из пришедших баров. Нет бара в сессии `+k` → точка `null` и `GapRecord` виден.
- Нет бара в сессии −1 → `Unalignable(base_missing)`, без отката на более ранний close.
- База каждого события — собственная (close сессии −1 этого события).
- Event Compare v0.1 работает только на `1day` `SeriesKey` (независимо от interval основного графика).
- Каждая точка траектории хранит реальную `TradingDate`, чтобы inspector показывал фактические даты.

| ID | Инвариант | Тест |
|---|---|---|
| INV-RC-1 | `R_t = 100·(P_t/P_base − 1)`; база `≤0`/NaN → `invalid_base` | GV-RC-01, GV-RC-02 |
| INV-RC-2 | Нормализованные значения идентичны (tol 1e-9) до/после pan, zoom, resize, prepend | GV-RC-03 |
| INV-RC-3 | Common base никогда не берётся из будущего относительно intent | GV-RC-04 |
| INV-RC-4 | Нет общей базы в пределах политики → `NoCommonBase` с подсказкой, ничего не применено | GV-RC-04 |
| INV-RC-5 | Смена interval: `exact` сохраняет значения на совпадающих моментах; `coarsened`/`unavailable` → статус `needs_confirmation`, сравнение не пересчитано молча | GV-RC-05 |
| INV-RC-6 | Comparison set: без дубликатов, без primary, ≤ 2, одинаковые session/adjustment/currency | GV-RC-06 |
| INV-RC-7 | Compared events: тот же инструмент, тот же тип, строго раньше выбранного, без дубликатов, ≤ 3 | GV-RC-07 |
| INV-RC-8 | `changeInstrument` атомарно очищает selected/compared events (они принадлежат старому инструменту) | GV-RC-07 |
| INV-RC-9 | BMO/AMC/DMH/выходные/праздники выравниваются по таблице выше | GV-EV-01…06 |
| INV-RC-10 | `unknown` timing и отсутствие календаря → `Unalignable`, без выдуманного времени | GV-EV-07, GV-EV-08 |
| INV-RC-11 | Пропущенный бар в окне → `null`, дальнейшие точки считаются от той же базы | GV-EV-09 |
| INV-RC-12 | `EventWindow`: целые, `from ≤ −1`, `to ≥ 0`, `to − from ≤ 60` | unit |
| INV-RC-13 | `ResearchSession.restore` применяет те же инварианты, что и команды (невалидное → ошибка, не частичное состояние) | GV-PS-02 |

---

## 5. Application (`src/application`)

Use cases — функции/маленькие классы, координирующие агрегаты и порты. Здесь живут generation-guard, отмена, порядок шагов и трансляция доменных событий в SDK-события.

| Use case | Вход | Агрегаты | Порты |
|---|---|---|---|
| `SetSeries` | `InstrumentRef, Interval` | RS.changeInstrument, новый SeriesStore | History, Stream, Calendar |
| `ApplyHistory` | `HistoryBatch` (+generation) | SeriesStore.applyHistory | — |
| `ApplyObservation` | `PriceObservation` | SeriesStore.applyObservation | Scheduler (reconcile debounce) |
| `LoadVisibleRange` | viewport change | читает ChartView, CoverageMap | History |
| `ChangeTimeframe` | `Interval` | RS.changeInterval, ChartView | History |
| `PinAnchor` / `ClearAnchor` | `AnchorIntent` | RS.pinAnchor + `resolveCommonBase` | — |
| `CompareInstruments` | `InstrumentRef[]` | RS.setComparisonInstruments | History (для новых рядов) |
| `SelectEvent` / `CompareEvents` | ids | RS.selectEvent / setComparedEvents + alignment | Events, History(1day), Calendar |
| `ReconcileHistory` | `KeyRange` | SeriesStore | History |
| `SaveResearch` (debounced on commit) | — | RS.state + ChartView viewport | Storage, Clock, Scheduler |
| `RestoreResearch` | snapshot / host intent | RS.restore, ChartView | Storage |
| `Destroy` | — | — | все: cancel/abort/unsubscribe |

### Ports (объявлены в `src/application/ports`, реализуются адаптерами)

```ts
interface HistoryPort   { load(key: SeriesKey, range: KeyRange, signal: AbortSignalLike): Promise<HistoryBatch> }
interface StreamPort    { subscribe(i: InstrumentRef, sink: (m: StreamMessage) => void): Lease }   // price | subscriptionStatus | connectionStatus
interface EventsPort    { list(i: InstrumentRef, type: 'earnings', range: DateRange, signal): Promise<EventRef[]> }
interface CalendarPort  { calendar(mic: string, range: DateRange, signal): Promise<CalendarSpec> }
interface ClockPort     { now(): UtcMillis }
interface SchedulerPort { setTimeout(fn, ms): Cancel; requestFrame(fn): Cancel }
interface StoragePort   { get(key): string | null; set(key, value): Result<void>; remove(key): void }   // ошибки quota/denied → Result
interface DiagnosticsPort { record(e: DiagnosticEvent): void }
interface TextMetricsPort { measure(text: string, font: FontToken): { width: number; ascent: number; descent: number } }   // для render-model, ADR-0010
interface Lease { release(): void }   // идемпотентно
type AbortSignalLike = { readonly aborted: boolean; addEventListener(type: 'abort', fn: () => void): void }
```

Порты типизированы доменными VO; DTO провайдера в портах не встречаются. `AbortSignalLike` — минимальный структурный тип, чтобы application не требовал DOM lib.

---

## 6. Presentation и persistence (supporting)

- `src/presentation/render-model`: чистые функции `(ChartView, scales, SeriesReadModel | ReturnSeries[], theme tokens) → PlotPrimitive[]`. Без DOM, переносимо. Canvas-адаптер только рисует примитивы.
- Различимость рядов не только цветом: `PlotPrimitive.stroke ∈ {solid, dashed, dotted}` + маркер-фигура + подпись в легенде (UXE-023).
- `src/persistence` (application-уровень): `ResearchSnapshotV1` + `migrate(unknown) → Result<ResearchSnapshotLatest>` (чистые функции) + `SnapshotRepository` поверх `StoragePort`. Схема snapshot — **не** доменная модель: restore идёт через `ResearchSession.restore`.
