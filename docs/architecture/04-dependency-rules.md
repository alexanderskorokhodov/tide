# 04 · Граф зависимостей и исполняемые архитектурные проверки

Статус: **PROPOSED**. Источник: контракт §15.3–15.4, ТЗ §12.1. Машиночитаемая версия правил — [`boundaries.json`](boundaries.json); `test:architecture` обязан читать именно её, чтобы документ и проверка не расходились.

## 1. Целевая раскладка модулей

```
src/
  domain/
    shared/         index.ts      ← Shared Kernel
    market-data/    index.ts      ← публичный контракт MD (Open Host)
    charting/       index.ts
    research/       index.ts
  application/
    ports/          index.ts      ← интерфейсы портов
    use-cases/      index.ts
    runtime/                      ← generation, leases, reconnect policy (без I/O, через порты)
    persistence/                  ← snapshot schema + миграции (чистые)
  presentation/
    render-model/                 ← чистые проекции в PlotPrimitive (без DOM)
    ui/                           ← DOM-компоненты toolbar/inspector/cards (browser)
  adapters/
    browser/                      ← canvas, pointer/keyboard/touch, ResizeObserver, localStorage, RAF scheduler
    fixtures/                     ← детерминированный Demo Data источник (реализует порты)
    http-client/                  ← wire contracts → domain (browser ACL для локального сервера)
  contracts/
    wire/                         ← Published Language v1: JSON DTO + единицы (без логики)
  sdk/
    index.ts                      ← ЕДИНСТВЕННЫЙ browser entry: createTide + публичные типы
    fixtures.ts                   ← публичный entry фабрики Demo Data источника
    diagnostics.ts                ← публичный entry developer-диагностики
server/                           ← Node, loopback: Twelve Data ACL → contracts/wire
playground/                       ← host-приложение, только через src/sdk/*.ts entries
tests/
  domain/  contracts/  architecture/  integration/  golden/
```

Имена могут отличаться; **зависимости — нет**.

## 2. Граф разрешённых зависимостей

```mermaid
flowchart TD
  SK["domain/shared"]
  MD["domain/market-data"]
  CH["domain/charting"]
  RC["domain/research"]
  PORTS["application/ports"]
  UC["application/use-cases · runtime · persistence"]
  RM["presentation/render-model"]
  UI["presentation/ui"]
  AB["adapters/browser"]
  AF["adapters/fixtures"]
  AH["adapters/http-client"]
  W["contracts/wire"]
  SDK["sdk (composition root)"]
  PG["playground"]
  SRV["server (Node)"]

  MD --> SK
  CH --> SK
  CH --> MD
  RC --> SK
  RC --> MD
  PORTS --> SK & MD & RC
  UC --> PORTS & SK & MD & CH & RC
  RM --> SK & MD & CH & RC
  UI --> UC & RM & PORTS
  AB --> PORTS & RM & SK
  AF --> PORTS & SK & MD & RC
  AH --> PORTS & W & SK & MD & RC
  SDK --> UC & PORTS & RM & UI & AB & AF & AH & SK & MD & CH & RC
  PG --> SDK
  SRV --> W

  classDef dom fill:#eef,stroke:#446
  class SK,MD,CH,RC dom
```

Отсутствующая стрелка = запрет. В частности: **RC ↛ CH, CH ↛ RC**, domain ↛ всё вне domain, adapters ↛ use-cases, playground ↛ всё кроме `sdk/*` entries, browser-граф ↛ `server/`.

## 3. Правила (R-xx) — то, что проверяет `test:architecture`

| ID | Правило | Как проверяется |
|---|---|---|
| R-01 | `domain/**` импортирует только `domain/**` (по матрице ниже) | resolved module graph |
| R-02 | Межконтекстный импорт — только через `index.ts` целевого контекста (no deep imports) | resolved path ≠ `<ctx>/index.ts` → fail |
| R-03 | `domain/research` ↛ `domain/charting` и наоборот | матрица |
| R-04 | `domain/**` не использует DOM/Node/браузерные globals: `window`, `document`, `globalThis`, `localStorage`, `sessionStorage`, `fetch`, `WebSocket`, `setTimeout`, `setInterval`, `requestAnimationFrame`, `performance`, `navigator`, `process`, `Date.now`, `new Date()` без аргументов, `Math.random`, `Intl.DateTimeFormat` | AST-scan идентификаторов + отдельный `tsconfig.domain.json` с `lib:["ES2022"]`, `types: []` |
| R-05 | `domain/**` не импортирует внешние пакеты (`node_modules`) | resolved path в `node_modules` → fail |
| R-06 | `application/**` ↛ `adapters/**`, `presentation/**`, `sdk/**`, `server/**` | матрица |
| R-07 | `adapters/**` ↛ `application/use-cases` (только порты), ↛ `sdk`, ↛ `server` | матрица |
| R-08 | `playground/**` импортирует только `src/sdk/index.ts`, `src/sdk/fixtures.ts`, `src/sdk/diagnostics.ts` | allow-list файлов |
| R-09 | Транзитивное замыкание browser entries (`src/sdk/*.ts`, `playground/**`) не содержит `server/**`, `node:*`, `@types/node`-only модулей | обход графа от entries |
| R-10 | `server/**` ↛ `src/**` кроме `src/contracts/wire/**` | матрица |
| R-11 | Нет циклов (SCC размера > 1) на уровне файлов и на уровне модулей | Tarjan по графу |
| R-12 | Учитываются: `import`, `import type`, `export … from`, `export * from`, `import()` dynamic, `require()`; пути резолвятся через `compilerOptions.paths`/aliases | TS Compiler API `ts.resolveModuleName` |
| R-13 | Неразрешимый спецификатор = fail (а не пропуск) | checker |
| R-14 | Формулы нормализации (`/ base`, `* 100`) не встречаются вне `domain/research` (эвристика-защита от дублирования правил) | AST-поиск бинарных выражений в `presentation`, `adapters`, `sdk` с пометкой; исключения — явный allow-list в `boundaries.json` |

### Матрица (строка импортирует столбец; ✓ — разрешено, `index` — только через index.ts)

| from \ to | shared | market-data | charting | research | app/ports | app/* | render-model | ui | adapters/* | wire | sdk | server |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| domain/shared | ✓ | | | | | | | | | | | |
| domain/market-data | index | ✓ | | | | | | | | | | |
| domain/charting | index | index | ✓ | | | | | | | | | |
| domain/research | index | index | | ✓ | | | | | | | | |
| application/ports | index | index | | index | ✓ | | | | | | | |
| application/* | index | index | index | index | ✓ | ✓ | | | | | | |
| presentation/render-model | index | index | index | index | | | ✓ | | | | | |
| presentation/ui | | | | | ✓ | ✓ | ✓ | ✓ | | | | |
| adapters/browser | index | | | | ✓ | | ✓ | | own | | | |
| adapters/fixtures | index | index | | index | ✓ | | | | own | | | |
| adapters/http-client | index | index | | index | ✓ | | | | own | ✓ | | |
| contracts/wire | | | | | | | | | | ✓ | | |
| sdk | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | ✓ | |
| playground | | | | | | | | | | | entries | |
| server | | | | | | | | | | ✓ | | ✓ |

`own` — адаптер импортирует только собственные файлы, не соседние адаптеры.

## 4. Обязательные команды (контракт §15.4)

| Команда | Что делает | Критерий |
|---|---|---|
| `npm run typecheck` | `tsc -p tsconfig.json --noEmit` **и** `tsc -p tsconfig.domain.json --noEmit` | exit 0 |
| `npm run test` | Vitest: `tests/domain` (environment `node`, без jsdom), `tests/contracts`, `tests/integration` | exit 0, 0 failed |
| `npm run test:architecture` | Checker по `boundaries.json` на реальном коде **+** прогон на `tests/architecture/fixtures/violations/*` с ожиданием fail | реальный код: 0 нарушений; каждый negative fixture: ≥1 ожидаемое нарушение с ожидаемым `ruleId` |
| `npm run build` | `vite build` browser entry (+ отдельная сборка server) | exit 0; бандл не содержит строк `server/`, `TWELVE_DATA_API_KEY` |

### `tsconfig.domain.json` (спецификация)

```jsonc
{
  "extends": "./tsconfig.base.json",
  "compilerOptions": { "lib": ["ES2022"], "types": [], "noEmit": true },
  "include": ["src/domain/**/*.ts"]
}
```

Важно: в текущем корневом `tsconfig.json` стоит `"types": ["node"]` и `lib` с `DOM` — значит сегодня домен компилируется с Node и DOM ambient-типами. Нужен базовый конфиг без `types`/DOM и отдельные проекты: domain (ES-only), browser (DOM), node (server/tests).

### Negative fixtures (минимум — каждый должен **ронять** checker)

| Fixture | Нарушение | Ожидаемое правило |
|---|---|---|
| `domain-imports-dom.ts` | `document.createElement` в `domain/charting` | R-04 |
| `domain-imports-adapter.ts` | `import … from '../../adapters/browser/canvas'` | R-01 |
| `research-imports-charting.ts` | `import type { ChartView } from '../charting'` | R-03 (type-only тоже ловится) |
| `deep-import.ts` | `import { x } from '../market-data/series-store'` из research | R-02 |
| `reexport-leak.ts` | `export * from '../../adapters/fixtures'` в domain | R-01 / R-12 |
| `dynamic-import.ts` | `await import('../../server/twelve-data')` из sdk | R-09 |
| `alias-import.ts` | `import … from '@adapters/browser'` через `paths` alias в domain | R-12 |
| `cycle-a.ts` ↔ `cycle-b.ts` | взаимный импорт | R-11 |
| `playground-deep.ts` | playground → `src/domain/research` | R-08 |
| `domain-date-now.ts` | `Date.now()` в domain | R-04 |

Fixtures лежат вне `src/` и не попадают в сборку; checker запускается на них с тем же `boundaries.json`, подменяя корень.

## 5. Портируемость (Flutter/Dart)

- Переносимое ядро = `domain/**` + `presentation/render-model` + `application/persistence` (миграции) + `contracts/wire`.
- Перенос подтверждается **не** именами папок, а: (1) ES-only компиляцией домена, (2) отсутствием globals (R-04), (3) language-neutral golden JSON в `tests/golden/` с ожидаемыми значениями, посчитанными независимо от реализации, (4) явными единицами (`…Ms`, `…Pct`, `…Pp`, `TradingDate` как строка).
- Dart-реализация вне scope v0.1; утверждать переносимость можно только как «семантика зафиксирована в golden JSON», не «работает в Flutter».
