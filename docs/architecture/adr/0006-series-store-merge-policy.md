# ADR-0006 · SeriesStore: идентичность баров, merge/dedupe/late/reconcile

- Статус: **Proposed** · 2026-12-13
- Требование: ТЗ §6, §11, §16; контракт §9, §10, §11; API-010/011 (нет sequence в WS), README хакатона (duplicates, gaps, out-of-order)

## Решение
1. Агрегат на `SeriesKey`; уникальность по `BarKey`; упорядоченность; `revision` монотонна; наружу — только immutable `SeriesReadModel`.
2. История: идемпотентный upsert; final заменяет provisional; provisional не заменяет final.
3. Observation → только provisional-бар своего бакета в пределах `lateWindowBuckets` (по умолчанию 1): open/close по `observedAt` с tie-break `arrivalSeq` (локальное правило, задокументировано как не-биржевой порядок); high/low — экстремумы; `volume = null`; `dayVolume` не суммируется. Точная копия observation — `duplicateIgnored`.
4. Observation в final-бар или старше окна → `staleNeedsReconcile(range)`; application планирует ограниченный targeted reconcile через `HistoryPort`.
5. Пропуски по календарю → `GapRecord`; закрытый рынок не gap; никаких фиктивных свечей/нулевых объёмов.
6. Stale-ответы отсекает **application** (generation guard), не store: store не знает о сетевых запросах.

## Альтернативы
- Дедупликация по timestamp — ложна для WS без sequence (контракт §10: совпадающий timestamp не доказывает дубликат).
- Event-sourcing журнала тиков — избыточно (контракт §15.2, P-06).

## Цена
Provisional-бары визуально отличаются и периодически сверяются с историей (REST-бюджет).

## Критерий провала
GV-MD-01…06 падают; повторный replay fixture-потока с дубликатами/out-of-order увеличивает число баров.
