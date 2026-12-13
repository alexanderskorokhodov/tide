# 06 · Gap analysis: текущий `src/` → целевая архитектура

Снимок: 2026-12-13, ветка `prototype/local-v0.1`, незакоммиченный код соседней сессии реализации (`src/core`, `src/data`, `src/render`, `src/persistence`, `src/sdk`, `src/interaction`). Это **наблюдение кода, а не результаты тестов**: здесь ничего не запускалось и код не менялся.

## Что уже совпадает с проектом (сохранить)

| Где | Что хорошо |
|---|---|
| `core/events.ts · alignEvent` | Таблица BMO/AMC/DMH совпадает с ADR-0005; DMH в неторговый день отклоняется (проект принял это правило); unknown → отказ с объяснением |
| `core/normalize.ts · resolveAnchor` | Представимость anchor по точному совпадению close-instant — это ровно `AnchorRepresentation` из ADR-0004; объяснение вместо молчаливого пересчёта |
| `core/normalize.ts · commonBase` | Никогда не смотрит вперёд; проверка положительной базы |
| `core/types.ts` | `volume: null` = неизвестно; `PriceObservation` не свеча; две оси статуса transport/data |
| `core/series.ts` | Official не понижается до provisional; дедупликация observations |
| `persistence/store.ts` | `KeyValueStorage` как порт, `parseSnapshot` с fallback |
| `data/source.ts` | Provider-neutral интерфейс, `AbortSignal`, типизированные `DataError` |

## Расхождения (по приоритету)

| # | Риск | Сейчас | Цель | Ссылка |
|---|---|---|---|---|
| G1 | **Высокий** — gate приёмки | Нет `test:architecture`, `tsconfig.domain.json`, negative fixtures; корневой tsconfig: `types: ["node"]` + `DOM` для всего | Checker на TS API по `boundaries.json`; ES-only проект домена | ADR-0008, 04 §4 |
| G2 | **Высокий** — DDD «по названию» | Плоский `core/` смешивает MD (series, calendar, timeframes), CH (timeScale, priceScale, timeTicks), RC (normalize, events) и persistence schema (`snapshot.ts`) | `domain/{shared,market-data,charting,research}` с публичными `index.ts`; `snapshot.ts` → `application/persistence` | ADR-0001, 01 |
| G3 | **Высокий** — время | `Bar.t: number` означает либо UTC-ms, либо `Date.UTC(y,m,d)` date key — различается комментарием | `BarKey` union или branded `UtcMillis`/`TradingDate`; минимум — бренды, чтобы компилятор ловил смешение | ADR-0003 |
| G4 | **Высокий** — портируемость | `core/time.ts` вызывает `Intl.DateTimeFormat` (tz-база платформы внутри ядра); `localDateKey(utcMs, tz)` используется в `normalize`/`timeframes` | `SessionCalendar` из готовых `openUtcMs/closeUtcMs`; `sessionOf(t)` вместо tz-конвертации; `Intl` — только в адаптере-генераторе календаря и в presentation-форматтерах | ADR-0003, R-04 |
| G5 | Средний | `commonBase(…, maxBack = 10)` — неявный сдвиг базы до 10 баров назад | `CommonBasePolicy.maxLookbackSlots`, по умолчанию 0, фактическая дата показывается, сдвиг требует действия пользователя | ADR-0004, GV-RC-04 |
| G6 | Средний | `SeriesStore(symbol: string, interval)` | `SeriesKey` (InstrumentRef c MIC/currency + session + adjustment + source) | 03 §2 |
| G7 | Средний | `mergeHistory(bars, official = true)` — finality как флаг вызова; `earliestReached`, счётчики diagnostics — публичные мутабельные поля агрегата | `Bar.finality`; `CoverageMap` в read model; diagnostics через `DiagnosticsPort`/MergeResult | ADR-0006 |
| G8 | Средний | `core/timeTicks.ts` использует `zonedParts` (Intl) | Выбор тиков — в `presentation/render-model` с `Formatter`/календарём на входе | ADR-0010 |
| G9 | Средний | `data/source.ts` и `data/fixtureSource.ts` в одном модуле с типами портов | `application/ports` (интерфейсы) + `adapters/fixtures` (реализация) | ADR-0002 |
| G10 | Низкий | `MarketEvent.symbol: string` | `EventRef.instrument: InstrumentRef` | 02 |
| G11 | Низкий | `package.json`: нет скриптов `test:architecture`, раздельного typecheck | см. 04 §4 | ADR-0008 |
| G12 | Проверить | Playground и server пока пусты — правило R-08/R-09 нужно ввести до их наполнения | `playground` → только `src/sdk/*.ts` entries; `server` → только `contracts/wire` | 04 |

## Рекомендуемый порядок миграции (без потери уже работающего)

1. **Сначала gate, потом перенос** (ТЗ §17.1): добавить `boundaries.json`-checker и `tsconfig.domain.json`; первый прогон ожидаемо красный — это baseline нарушений.
2. Механически перенести файлы `core/*` в контексты (`git mv`-эквивалент без коммита), добавить `index.ts`, починить импорты. Логика не меняется.
3. Ввести branded `UtcMillis`/`TradingDate` и `SessionCalendar.fromSpec` (G3, G4) — самая рискованная правка; прогнать golden GV-EV/GV-MD с `TZ=UTC` и `TZ=Asia/Tokyo`.
4. `CommonBasePolicy` (G5), `SeriesKey` (G6), finality/coverage (G7).
5. Подключить golden JSON из `docs/architecture/golden/` в `tests/domain`.
6. Только после зелёного `typecheck && test && test:architecture` — интеграция UI (ТЗ §12.1: «затем писать domain tests и интегрировать UI»).

## Открытые вопросы к владельцу

- Нужен ли режим `maxLookbackSlots > 0` в UI v0.1 (кнопка «use <date>») или достаточно объяснения? Проект предполагает кнопку.
- Currency mismatch в Fixed Anchor: v0.1 отклоняет; альтернатива — `local_return` режим с явной подписью (MET-011).
