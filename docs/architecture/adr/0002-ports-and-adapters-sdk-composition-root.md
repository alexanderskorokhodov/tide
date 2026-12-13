# ADR-0002 · Ports & Adapters, SDK как composition root, ACL для провайдера

- Статус: **Proposed** · 2026-12-13
- Требование: ТЗ §11, §12, §12.1, §13; контракт §2, §7, §15.3; API-010 (ключ только на сервере)

## Решение
1. Порты (`HistoryPort`, `StreamPort`, `EventsPort`, `CalendarPort`, `ClockPort`, `SchedulerPort`, `StoragePort`, `DiagnosticsPort`) объявлены в `application/ports` и типизированы доменными VO.
2. Адаптеры: `adapters/fixtures` (Demo Data, детерминированный, с управлением replay/pause/ошибками), `adapters/http-client` (browser ACL: wire → domain), `adapters/browser` (Canvas, pointer/keyboard/touch, ResizeObserver, localStorage, RAF).
3. `server/` (Node, только `127.0.0.1`) — ACL Twelve Data → `contracts/wire` v1. Ключ читается из env процесса сервера, не логируется, не попадает в ответы и бандл.
4. `src/sdk/index.ts` — единственное место, где собираются конкретные адаптеры (composition root) и единственный browser entry вместе с `sdk/fixtures.ts`, `sdk/diagnostics.ts`. Playground — host, использует только их.
5. Для одной серии один владелец ingestion: `auto` (data source) или `manual` (`setHistory`/`pushLiveUpdate`); переключение — явная команда.

## Альтернативы
- Fixture как «режим» внутри домена (`if (source==='fixture')`) — отвергнуто: доменная логика зависит от источника.
- Прямой WS к Twelve Data из браузера с ключом — допустим только как BYOK-эксперимент (контракт §3), в v0.1 не используется: ключ стал бы доступен странице.
- Отдельная библиотека DI-контейнера — не нужна, ручная сборка в `createTide`.

## Цена
Два ACL (server, browser) и wire-контракт; дублирование валидации на входе в домен — сознательно (граница доверия).

## Критерий провала
GV-AD-01 показывает, что замена fixture → provider-shaped stub требует правки хотя бы одного файла `src/domain/**`; или бандл браузера содержит код `server/`.
