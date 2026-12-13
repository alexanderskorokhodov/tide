# ADR-0007 · Research snapshot: versioned JSON, миграции, restore через агрегат

- Статус: **Proposed** · 2026-12-13
- Требование: ТЗ §10, §13 (getSnapshot/restoreSnapshot); контракт §8, §15.2; workspace §17.1/17.4; UXE-018/020

## Решение
1. `ResearchSnapshot = {schema: "tide.research", version, scope, research: ResearchState, view: {viewport (доменные ключи), chartType, priceScaleMode, panels}}`. Без баров, тиков, секретов, пикселей, индексов. Цель ≤ 64 KiB (контракт workspace §17.4, бюджет для проверки).
2. `application/persistence`: `migrate(unknown) → Result<Latest>` — цепочка чистых функций `vN → vN+1`; неизвестная/будущая версия → `incompatible_schema`.
3. Restore = `ResearchSession.restore(state)` + `ChartView` из viewport: те же инварианты, что у команд; при любой ошибке — **целиком** defaults + `persistenceUnavailable{reason}`; частичного применения нет.
4. Приоритет: принудительный host intent → явный initial intent → совместимый сохранённый snapshot → defaults (открытие DEMOB из host не восстанавливает DEMOA).
5. Запись: после committed команды/жеста и при `visibilitychange: hidden`, с debounce (начальное значение 250 ms — параметр для измерения, не SLA). Никогда на pointermove/tick/frame.
6. `StoragePort` возвращает `Result`; blocked/quota → график продолжает работать, статус сохранения `limited`. Ключ = host-заданный `SnapshotScope`; `localStorage.clear()` запрещён.
7. Snapshot-схема — **не** доменная модель и живёт вне `domain/`.

## Альтернативы
- Хранить `ResolvedBase`/значения доходностей — быстрее restore, но устаревает при сверке истории; хранится только intent.
- IndexedDB кэш истории — opt-in позже (контракт §8).

## Критерий провала
GV-PS-01…05 падают; размер snapshot > 64 KiB на типичном исследовании; запись в storage при hover.
