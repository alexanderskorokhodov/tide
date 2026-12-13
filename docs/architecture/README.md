# Tide Local Prototype v0.1 — архитектурный пакет (верхнее проектирование)

Статус: **PROPOSED · design-only · 2026-12-13**. Это проектные решения, а не результаты реализации: тесты по этому пакету ещё не запускались, переносимость не подтверждена исполнением. Реализация ведётся отдельной сессией в этой же рабочей директории; пакет не меняет `src/`.

Метки силы утверждений (doctrine): **DOCUMENTED** — из источника; **PROPOSED** — проектное решение; **OBSERVED** — измерено (в этом пакете таких нет).

## Состав

| Документ | Что внутри |
|---|---|
| [01-context-map.md](01-context-map.md) | 3 доменных контекста + 2 supporting, DDD-отношения (ACL, OHS, Published Language, Customer/Supplier, Conformist, Separate Ways, Shared Kernel), владение данными, командные потоки |
| [02-ubiquitous-language.md](02-ubiquitous-language.md) | Глоссарий по контекстам с единицами и запрещёнными терминами («impact», «abnormal return», «total return», «live» для Demo Data…) |
| [03-domain-model.md](03-domain-model.md) | Агрегаты `SeriesStore`, `ChartView`, `ResearchSession`; VO; доменные сервисы; 40+ инвариантов `INV-*` с владельцем и тестом; use cases; порты |
| [04-dependency-rules.md](04-dependency-rules.md) + [boundaries.json](boundaries.json) | Целевая раскладка, граф и матрица разрешённых зависимостей, правила R-01…R-14, обязательные команды, negative fixtures, спецификация `tsconfig.domain.json` |
| [05-golden-vectors.md](05-golden-vectors.md) + [golden/](golden/) | Language-neutral JSON-векторы с независимо посчитанными ожиданиями (MD, CH, RC-anchor, RC-events, persistence, adapter swap) + явный тестовый календарь |
| [06-gap-analysis.md](06-gap-analysis.md) | Сравнение текущего `src/` с целевой архитектурой, порядок миграции, открытые вопросы |
| [adr/](adr/) | ADR-0001…0010 (решение, альтернативы, цена, критерий провала) |

### ADR

| # | Решение |
|---|---|
| [0001](adr/0001-modular-monolith-bounded-contexts.md) | Модульный монолит: Market Data, Charting, Research & Comparison; supporting — Data Runtime, Host/Presentation/Persistence |
| [0002](adr/0002-ports-and-adapters-sdk-composition-root.md) | Ports & Adapters, SDK — composition root, ACL Twelve Data на loopback-сервере, wire-контракт |
| [0003](adr/0003-explicit-time-model-and-calendar.md) | `UtcMillis` ≠ `TradingDate`; календарь как явные данные; домен без `Intl` |
| [0004](adr/0004-fixed-anchor-semantics.md) | Anchor intent, common base без будущего, политика сдвига по умолчанию 0, смена timeframe с объяснением |
| [0005](adr/0005-event-clock-and-alignment.md) | Сессии −1/0/+k по календарю; BMO/AMC/DMH/unknown; собственная база каждого события |
| [0006](adr/0006-series-store-merge-policy.md) | Идентичность баров, final vs provisional, late/duplicate/tie-break, reconcile, gaps |
| [0007](adr/0007-research-snapshot-and-persistence.md) | Versioned snapshot, миграции, restore через агрегат, приоритет host intent, запись только на commit |
| [0008](adr/0008-architecture-fitness-functions.md) | Собственный checker на TypeScript Compiler API (без новых зависимостей) + negative fixtures |
| [0009](adr/0009-data-runtime-generations-and-status.md) | Generation guard, leases, reconnect, две оси статуса, идемпотентный destroy |
| [0010](adr/0010-rendering-as-adapter.md) | RenderModel (чистый, переносимый) → Canvas (только рисует), нет idle-кадров |

## Трассировка требований → проект

| Требование (ТЗ / контракт) | Где закрыто |
|---|---|
| ТЗ §12.1: context map, ubiquitous language | 01, 02 |
| ТЗ §12.1: VO, сущности, инварианты, domain services | 03 (`INV-*`), ADR-0004/0005/0006 |
| ТЗ §12.1: SeriesStore / ResearchSession / ChartView — раздельная ответственность | 03 §2–4, правило R-03 |
| ТЗ §12.1: domain ↛ DOM/Canvas/Node/сеть/storage/SDK | R-01, R-04, R-05, `tsconfig.domain.json` |
| ТЗ §12.1: test:architecture по resolved imports, alias, re-export, dynamic, циклы, negative fixture | ADR-0008, 04 §3–4 |
| ТЗ §12.1: browser entry ↛ server adapter | R-09, ADR-0002 |
| ТЗ §12.1: golden — anchor при zoom/pan/resize/prepend/timeframe, common base, no future base | GV-RC-01…05, GV-CH-01…03 |
| ТЗ §12.1: golden — BMO/AMC/holidays/DST/unknown/missing | GV-EV-01…10 |
| ТЗ §12.1: golden — merge/dedupe/late/reconcile | GV-MD-01…06 |
| ТЗ §12.1: golden — snapshot/migration, независимые экземпляры | GV-PS-01…05 |
| ТЗ §12.1: замена адаптера без изменения domain | GV-AD-01/02, ADR-0002 |
| ТЗ §7: Fixed Anchor Compare | ADR-0004, INV-RC-1…6 |
| ТЗ §8: Event Compare, правила привязки | ADR-0005, INV-RC-7…12 |
| ТЗ §10: Research Continuity | ADR-0007 |
| ТЗ §11: Fixture / Twelve Data режимы, ключ на сервере | ADR-0002, ADR-0009 |
| ТЗ §13: публичный API и семантические события | 01 §2 (OHS), 02 (SemanticEvent), 03 §5 |
| ТЗ §16: нет устаревших ответов, destroy, несколько экземпляров | ADR-0009, GV-AD-03, GV-PS-04 |
| Flutter/Dart переносимость | 04 §5, golden JSON, ADR-0003, ADR-0010 |

## Источники (прочитаны 2026-12-13, только чтение)

- ТЗ: `personal-operations/projects/tide/local-prototype-v0.1-prompt.md@3b662e1`
- Архитектурный контракт и §15: `intelligence/architecture/market-chart-addon-v0.1.md@03fee7f`
- Workspace capabilities: `intelligence/architecture/tide-workspace-capabilities-v0.1.md@main`
- UX-контракт: `interface-intelligence/applications/tide-capabilities-v0.1.md@main`
- Engineering doctrine: `intelligence/philosophy/engineering-doctrine.md@main`
- История решений: `personal-operations/projects/tide/history/2026-12-13-event-compare-local-prototype-chat.md@daa64ec`; decision `@60736410`
- Исследования: MET `@33031eb`, UXE `@500b054`, API (API-001…068) `@main`; ANA/CMP/INT/CNT/TRU/EMB/EVT/GAP — через решение и синтез, повторно не читались целиком.

Разрешённое противоречие источников: workspace contract §9.2 откладывал счёт «N торговых сессий», локальное ТЗ §8 его требует → ADR-0005 (только при явном календаре, иначе отказ с причиной).

## Связь с `ARCHITECTURE.md`

ТЗ §18 требует локальный `ARCHITECTURE.md`. Этот каталог — его подробная часть; корневой (или `docs/ARCHITECTURE.md`, на который уже ссылается `src/core/types.ts`) должен ссылаться сюда и содержать фактические результаты gates после реализации. Чтобы не конфликтовать с сессией реализации, этот пакет сам `ARCHITECTURE.md` не создаёт.
