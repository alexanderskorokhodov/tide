# ADR-0004 · Семантика Fixed Anchor: intent, common base, смена timeframe

- Статус: **Proposed** · 2026-12-13
- Требование: ТЗ §7; контракт §15.4 (golden); MET-001/003; GAP-001, CMP-004/017/022/026, UXE-001/002; workspace §9.1

## Решение
1. В `ResearchSession` хранится **`AnchorIntent`** (что выбрал пользователь: close торговой даты или close intraday-бара), а не индекс и не пиксель. `ResolvedBase` вычисляется функцией `resolveCommonBase` и не хранится в snapshot.
2. Формула: `R_t = 100·(P_t / P_base − 1)` в `Percent`; разность — `R_a − R_b` в `PercentagePoints`, подпись «return difference», не «abnormal/excess return».
3. **Common base**: последний календарный слот `≤ intent`, где у всех рядов есть валидный бар; поиск назад ограничен `CommonBasePolicy.maxLookbackSlots` (по умолчанию **0**). Вперёд — никогда. При неудаче `NoCommonBase` с подсказкой ближайшей более ранней общей базы; UI показывает объяснение и действие «use <date>».
4. Pan/zoom/resize/prepend не пересчитывают базу (код-путь не вызывается). Пересчёт — только при изменении intent, набора, interval или ревизии бара базы (`base_revised` — видимое уведомление).
5. **Смена timeframe**: `anchorRepresentation(intent, newInterval, calendar)`:
   - `exact` — момент close базы совпадает с close бара нового interval (daily → intraday: close последнего intraday-бара сессии = close сессии);
   - `coarsened{explanation, suggestion}` — intraday intent на daily; **не применяется молча**, сравнение в статусе `needs_confirmation`;
   - `unavailable{reason}` — нет данных/календаря.
6. v0.1: сравниваются ряды с одинаковыми `SessionPolicy`, `AdjustmentPolicy`, `currency`; иначе `incomparable` с причиной (MET-011: смешивание валют не молча).

## Альтернативы
- База = первая видимая точка (TradingView/Highcharts) — именно тот разрыв, который Tide закрывает.
- Автоматический сдвиг базы назад до 10 баров (текущий `commonBase(maxBack = 10)`) — удобно, но меняет смысл без согласия пользователя; допускается только как явная политика с показом фактической даты.
- Log-return шкала (MET-001 вариант G) — оставлена на потом; v0.1 использует простой процент по ТЗ §7.

## Цена
Дополнительное UI-состояние `needs_confirmation` и подсказки.

## Критерий провала
Любой из GV-RC-02…05 падает; или в presentation/adapters найдено деление на базу (правило R-14).
