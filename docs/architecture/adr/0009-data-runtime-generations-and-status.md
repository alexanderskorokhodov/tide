# ADR-0009 · Data Runtime: generation guard, leases, две оси статуса

- Статус: **Proposed** · 2026-12-13
- Требование: ТЗ §6 (lazy history, incremental last bar), §11, §16 (нет устаревших ответов, destroy, несколько экземпляров); контракт §9, §11, §12

## Решение
1. Каждый запрос получает `generation` контекста `(instanceId, primarySeriesKey)`; смена инструмента/interval инкрементирует generation и `abort()` старых запросов; поздний ответ отбрасывается до вызова use case (GV-AD-03).
2. Lazy loading: loader вычисляет недостающие диапазоны из `CoverageMap` + prefetch, объединяет одинаковые запросы, ограничивает параллелизм; prepend не двигает viewport (INV-CH-4).
3. `StreamPort.subscribe → Lease`; data source ведёт ref-count; `destroy()` экземпляра освобождает только свои leases; общий источник закрывает подписку при последнем потребителе.
4. Reconnect: bounded exponential backoff + jitter через `SchedulerPort`; после reconnect — запрос истории с перекрытием последнего сверенного участка; `GapRecord(stream_gap)` до подтверждённого repair.
5. Статусы: `TransportStatus` и `DataStatus` — независимые оси, публикуются через SDK `statusChanged`; open socket ≠ свежие данные; fixture-поток всегда помечен Demo Data.
6. `destroy()` идемпотентен: флаг destroyed, abort запросов, отмена таймеров/RAF/debounce, отписка observers/listeners, release leases; после destroy любые callbacks no-op. Diagnostics показывает счётчики ресурсов.

## Альтернативы
- Последний-ответ-побеждает без generation — даёт «старые цены под новым тикером».
- SharedWorker/межвкладочный координатор — не нужен в v0.1 (контракт §12).

## Критерий провала
После 100 циклов create/destroy diagnostics показывает ненулевые собственные таймеры/listeners/leases; GV-AD-03 падает.
