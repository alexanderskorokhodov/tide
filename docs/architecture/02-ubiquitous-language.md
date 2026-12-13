# 02 · Ubiquitous Language

Статус: **PROPOSED**. Одно слово — одно значение внутри контекста. Термины в коде (типы, функции, события SDK) используют английский столбец дословно. UI-подписи могут быть локализованы, но не могут менять смысл. Источники смыслов: MET-001…012, API-006/014/028–036, UXE-002/013/016/024–029, контракт §5, §10, §15.

Легенда: **Owner** — контекст, единственно уполномоченный создавать/изменять значение. VO — value object, E — entity/aggregate root, S — domain service, Ev — domain event.

## Shared Kernel

| Term | Тип | Определение | Единица / формат | Запрещено путать с |
|---|---|---|---|---|
| `UtcMillis` | VO (branded number) | Точный момент времени | целые ms от Unix epoch UTC | `TradingDate`, локальное время, `Date` |
| `TradingDate` | VO (branded string) | Торговая дата биржи (exchange-local), без времени суток | `YYYY-MM-DD` | UTC-полночь, `UtcMillis` |
| `DurationMs` | VO | Длительность | ms | число баров |
| `Percent` | VO | Процентное изменение | `%` (5 = +5%) | доли (0.05), pp |
| `PercentagePoints` | VO | Разность двух `Percent` | `pp` | `%` |
| `DomainError` | VO | Типизированный отказ (код + детали), не исключение | `{code, …}` | `Error` с текстом |

## Market Data (MD)

| Term | Тип | Определение | Инвариант / правило |
|---|---|---|---|
| `InstrumentRef` | VO | Идентичность инструмента у источника: `symbol` + `mic`/exchange + `currency` + `assetType` | Bare ticker недостаточен; равенство — по всем полям |
| `Interval` | VO | Размер бара: `1min`,`5min`,`15min`,`1h`,`1day`,`1week` | Intraday ↔ «session-dated» (1day+) — разные семейства ключей |
| `SessionPolicy` | VO | `regular` (v0.1 единственная) \| `extended` | Входит в `SeriesKey` |
| `AdjustmentPolicy` | VO | `splits` \| `none` \| `all` | Входит в `SeriesKey`; ряды с разной политикой несопоставимы |
| `SeriesKey` | VO | `InstrumentRef + Interval + SessionPolicy + AdjustmentPolicy + sourceId` | Всё, что меняет значения, входит в ключ |
| `BarKey` | VO | Идентичность бара: intraday → `open: UtcMillis`; 1day → `date: TradingDate`; 1week → `TradingDate` понедельника недели | Внутри `SeriesKey` уникален |
| `Bar` | VO | OHLCV одного интервала: `key, open, high, low, close, volume, finality` | `low ≤ min(open,close) ≤ max(open,close) ≤ high`; цены конечные > 0; `volume ≥ 0` или `null` (= неизвестно, **не 0**) |
| `BarFinality` | VO | `final` (из истории) \| `provisional` (сформирован локально из observations) | Final имеет приоритет над provisional при сверке |
| `PriceObservation` | VO | Наблюдение цены из потока: `instrument, price, observedAt: UtcMillis, dayVolume?` | **Не сделка и не свеча**; `dayVolume` накопительный, не суммируется |
| `FormingBar` | — (роль provisional-бара) | Последний provisional-бар, который ещё принимает observations | Ровно один на `SeriesKey` |
| `HistoryBatch` | VO | Ответ истории: `requestedRange, coveredRange, bars, fetchedAt, source, earliestAvailable?` | Пустой ответ ≠ конец истории |
| `SeriesStore` | E (aggregate root на `SeriesKey`) | Хранит бары, coverage, gaps, revision | См. INV-MD-* в [03-domain-model](03-domain-model.md) |
| `SeriesReadModel` | VO (immutable) | Read-only снимок ряда для других контекстов: `bars`, `revision`, `coverage`, `gaps` | Не мутируется; новая ревизия → новый объект |
| `CoverageMap` | VO | Диапазоны `loaded` \| `loadedEmpty` \| `failed` \| `uncertain` | Loading — статус runtime, не домена |
| `GapRecord` | VO | Ожидаемые по календарю, но отсутствующие бары: `fromKey, toKey, expectedCount, cause: missing_in_source \| stream_gap, repair: pending \| repaired \| unrepairable` | Пропуск **не заполняется** фиктивными свечами |
| `SessionCalendar` | VO | Торговые сессии биржи: для `TradingDate` → `{open: UtcMillis, close: UtcMillis, early?: boolean}` или «не торговый день»; плюс `zoneId` | Данные приходят **явно** через `CalendarPort`; домен не вычисляет DST и не знает праздников сам |
| `Revision` | VO | Монотонный номер изменения `SeriesStore` | Производные расчёты инвалидируются по ревизии |
| `Provenance` | VO | `source` (`fixture-demo` \| `twelve-data` \| `manual`), `fetchedAt`, `synthetic: boolean` | `synthetic=true` → UI обязан показать **Demo Data** |

## Charting (CH)

| Term | Тип | Определение | Правило |
|---|---|---|---|
| `XDomain` | VO | Природа оси X: `time` (значения `UtcMillis`/`TradingDate` проецируются в упорядоченные слоты) \| `sessionOffset` (целые k) | CH не знает, что означает значение финансово |
| `Viewport` | VO | Видимое окно в доменных координатах: `{mode: "range", from, to}` \| `{mode: "followLive", span, rightOffset}` | **Никогда** индексы массива или пиксели |
| `ChartView` | E (aggregate root на экземпляр графика) | Viewport + `chartType` + `priceScaleMode` (`auto`/`manual`) + `valueMode` (`price`/`percent`) + размеры plot area | Не может менять `ResearchSession` |
| `TimeScale` | S/VO | Отображение слот ↔ x px при данных viewport и ширине | Zoom фиксирует доменную точку под курсором |
| `PriceScale` | S/VO | Отображение value ↔ y px; autoscale по видимому срезу | Autoscale использует только видимые значения |
| `CrosshairSelection` | VO (эфемерный) | Выбранный слот + snap к бару; на touch — закрепляемый | Свеча = интервал, не цена в момент курсора |
| `OverviewWindow` | VO | Положение `Viewport` внутри полного покрытия + `homeViewport` для «вернуться» | Только ориентация, не второй график-исследование |
| `PlotPrimitive` | VO | Готовые к рисованию примитивы (rect/line/text/marker) | Производится presentation, рисуется адаптером |

## Research & Comparison (RC)

| Term | Тип | Определение | Правило |
|---|---|---|---|
| `ResearchSession` | E (aggregate root на экземпляр Tide) | Предмет исследования: primary `InstrumentRef`, `Interval`, `ResearchMode`, `AnchorIntent?`, comparison set, выбранное событие, сравниваемые события, `EventWindow` | Все изменения атомарны и валидируются в одном методе; см. INV-RC-* |
| `ResearchMode` | VO | `price` \| `compareInstruments` \| `compareEvents` | Compare instruments и Compare events — **разные операции** (UXE-016/017) |
| `AnchorIntent` | VO | Что пользователь закрепил: `{at: TradingDate} ` (close торговой даты) \| `{at: UtcMillis, interval}` (close завершённого бара) + `field: "close"` | Хранится в snapshot; не зависит от viewport |
| `ResolvedBase` | VO | Фактическая база для набора рядов: `baseKey`, `baseCloseAt: UtcMillis`, `values: Map<SeriesKey, price>`, `shiftedFromIntent: boolean` | Только из **завершённых** баров с `time ≤ intent`; никогда из будущего |
| `CommonBasePolicy` | VO | `maxLookbackSlots` (по умолчанию **0**) | Сдвиг базы назад только явно и с показом фактической даты |
| `AnchorRepresentation` | VO | Результат смены interval: `exact` \| `coarsened{explanation, suggestion}` \| `unavailable{reason}` | Coarsened не применяется молча |
| `ComparisonSpec` | VO | Для `compareInstruments`: primary + 1..2 `InstrumentRef` + anchor + `CommonBasePolicy` | Одинаковые `SessionPolicy`, `AdjustmentPolicy`, `currency`; без дубликатов |
| `ReturnSeries` | VO | Точки `{x, value: Percent \| null, sourceKey}` | `null` = отсутствие, не 0 и не интерполяция |
| `ReturnDifference` | VO | `R_a − R_b` в `PercentagePoints` на общем x | Описательная разность, **не** abnormal return |
| `EventRef` | VO | Событие: `id, instrument, type: "earnings", date: TradingDate, timing: EventTiming, provenance` | Не превращается в выдуманный timestamp |
| `EventTiming` | VO | `bmo` (до открытия) \| `amc` (после закрытия) \| `dmh` (в течение сессии) \| `unknown` | Из Twelve Data: `Pre Market`→`bmo`, `After Hours`→`amc`, `Time Not Supplied`→`unknown` (перевод в ACL) |
| `EventPrecision` | VO | `sessionTimed` (дата + timing) \| `exactInstant` (подтверждённый момент; v0.1 не используется) \| `dateOnly` | v0.1: точное время публикации не утверждается |
| `SessionOffset` | VO (integer) | k — номер торговой сессии относительно реагирующей: −1 = база, 0 = первая реагирующая, +1, +2… | Считается **по календарю**, а не по пришедшим барам |
| `EventAlignment` | VO | `{baseSession: TradingDate, reactingSession: TradingDate, mixedSession: boolean}` | `mixedSession=true` для `dmh` |
| `EventWindow` | VO | `[from: SessionOffset, to: SessionOffset]`, `from ≤ −1 < 0 ≤ to` | Одинаковое для всех сравниваемых событий |
| `EventTrajectory` | VO | `ReturnSeries` по `SessionOffset` для одного события + реальные даты каждой точки | Собственная база каждого события |
| `Unalignable` | VO | Причина отказа: `timing_unknown` \| `timing_inconsistent` \| `base_missing` \| `calendar_unknown` \| `outside_calendar_range` \| `not_previous` | Видно пользователю, не скрывается |

### Доменные события (RC, только семантически значимые)

`AnchorPinned`, `AnchorCleared`, `ComparisonChanged`, `EventSelected`, `EventComparisonChanged`, `InstrumentChanged`, `IntervalChanged`. MD: `CoverageChanged`. Это возвращаемые значения методов агрегатов, а не event bus.

## Host / Presentation / Persistence

| Term | Определение |
|---|---|
| `TideInstance` | Экземпляр, созданный `createTide`; владеет своим runtime-scope; `destroy()` идемпотентен |
| `ResearchSnapshot` | Versioned JSON: `{schema:"tide.research", version, scope, research, view}` — intents и доменные координаты, **без баров и секретов** |
| `SnapshotScope` | Ключ хранения, задаётся host: `app/userScope/widgetKey/schemaVersion` |
| `SemanticEvent` (SDK) | `instrumentSelected`, `pointFocused`, `rangeChanged`, `anchorChanged`, `comparisonChanged`, `eventSelected`, `statusChanged`, `persistenceUnavailable` |
| `TransportStatus` | `idle`/`connecting`/`open`/`retrying`/`offline`/`closed`/`auth_error` |
| `DataStatus` | `empty`/`loading`/`cached`/`forming`/`reconciling`/`partial`/`history_covered` — **независимая ось** от transport |
| `Demo Data` | Обязательная видимая метка для `Provenance.synthetic=true` |

## Слова, которые запрещены в коде и UI v0.1

| Нельзя | Почему (источник) | Использовать |
|---|---|---|
| «impact», «caused by event», «реакция вызвана» | Причинность не устанавливается (MET-003/005, UXE-029) | «change after event», «изменение после события» |
| «abnormal return», «CAR», «alpha» | Нет модели expected return (MET-004/005) | «return difference, pp» |
| «total return», «доходность портфеля» | Нет дивидендов/реинвестирования (workspace §9.1) | «price change, %» |
| «buyers/sellers dominated» | OHLCV не даёт направления агрессора (MET-010) | «volume» |
| «significant», p-value | Нет статистической модели (MET-012) | — |
| «live» для fixture-потока | Синтетика ≠ реальный рынок (ТЗ §2, §11) | «Demo Data · replay» |
| «session N» без календаря | Число баров ≠ число сессий (workspace §9.2) | `Unalignable(calendar_unknown)` |
| «index», «offset в массиве» в snapshot/viewport | Prepend истории меняет индексы (контракт §8) | `UtcMillis`/`TradingDate` |
