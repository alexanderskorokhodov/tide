# 04 · Dependency graph and executable architecture checks

Status: **PROPOSED**. Source: contract §15.3–15.4, spec §12.1. The machine-readable version of the rules is [`boundaries.json`](boundaries.json); `test:architecture` must read exactly that file so the document and the check cannot drift apart.

## 1. Target module layout

```
src/
  domain/
    shared/         index.ts      ← Shared Kernel
    market-data/    index.ts      ← MD public contract (Open Host)
    charting/       index.ts
    research/       index.ts
  application/
    ports/          index.ts      ← port interfaces
    use-cases/      index.ts
    runtime/                      ← generation, leases, reconnect policy (no I/O, through ports)
    persistence/                  ← snapshot schema + migrations (pure)
  presentation/
    render-model/                 ← pure projections into PlotPrimitive (no DOM)
    ui/                           ← DOM components toolbar/inspector/cards (browser)
  adapters/
    browser/                      ← canvas, pointer/keyboard/touch, ResizeObserver, localStorage, RAF scheduler
    fixtures/                     ← in-memory test doubles only (no product data mode, ADR-0011)
    http-client/                  ← wire contracts → domain (browser ACL for the local server)
  contracts/
    wire/                         ← Published Language v1: JSON DTOs + units (no logic)
  sdk/
    index.ts                      ← THE ONLY browser entry: createTide + public types
    diagnostics.ts                ← public entry of developer diagnostics
server/                           ← Node, loopback: Twelve Data ACL → contracts/wire
playground/                       ← host application, only via the src/sdk/*.ts entries
tests/
  domain/  contracts/  architecture/  integration/  golden/
```

Names may differ; **dependencies may not**.

## 2. Allowed dependency graph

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

A missing arrow = forbidden. In particular: **RC ↛ CH, CH ↛ RC**, domain ↛ anything outside domain, adapters ↛ use-cases, playground ↛ anything except the `sdk/*` entries, browser graph ↛ `server/`.

## 3. Rules (R-xx) — what `test:architecture` checks

| ID | Rule | How it is checked |
|---|---|---|
| R-01 | `domain/**` imports only `domain/**` (per the matrix below) | resolved module graph |
| R-02 | A cross-context import goes only through the target context's `index.ts` (no deep imports) | resolved path ≠ `<ctx>/index.ts` → fail |
| R-03 | `domain/research` ↛ `domain/charting` and vice versa | matrix |
| R-04 | `domain/**` uses no DOM/Node/browser globals: `window`, `document`, `globalThis`, `localStorage`, `sessionStorage`, `fetch`, `WebSocket`, `setTimeout`, `setInterval`, `requestAnimationFrame`, `performance`, `navigator`, `process`, `Date.now`, argument-less `new Date()`, `Math.random`, `Intl.DateTimeFormat` | AST scan of identifiers + a separate `tsconfig.domain.json` with `lib:["ES2022"]`, `types: []` |
| R-05 | `domain/**` imports no external packages (`node_modules`) | resolved path in `node_modules` → fail |
| R-06 | `application/**` ↛ `adapters/**`, `presentation/**`, `sdk/**`, `server/**` | matrix |
| R-07 | `adapters/**` ↛ `application/use-cases` (ports only), ↛ `sdk`, ↛ `server` | matrix |
| R-08 | `playground/**` imports only `src/sdk/index.ts`, `src/sdk/diagnostics.ts` | file allow-list |
| R-09 | The transitive closure of browser entries (`src/sdk/*.ts`, `playground/**`) contains no `server/**`, `node:*`, or `@types/node`-only modules | graph traversal from the entries |
| R-10 | `server/**` ↛ `src/**` except `src/contracts/wire/**` | matrix |
| R-11 | No cycles (SCC of size > 1) at file level and at module level | Tarjan over the graph |
| R-12 | All forms are counted: `import`, `import type`, `export … from`, `export * from`, dynamic `import()`, `require()`; paths are resolved through `compilerOptions.paths`/aliases | TS Compiler API `ts.resolveModuleName` |
| R-13 | An unresolvable specifier = fail (not a skip) | checker |
| R-14 | Normalization formulas (`/ base`, `* 100`) do not appear outside `domain/research` (a heuristic guard against duplicated rules) | AST search of binary expressions in `presentation`, `adapters`, `sdk`, flagged; exceptions only via an explicit allow-list in `boundaries.json` |

### Matrix (row imports column; ✓ — allowed, `index` — only via index.ts)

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

`own` — an adapter imports only its own files, not sibling adapters.

## 4. Mandatory commands (contract §15.4)

| Command | What it does | Criterion |
|---|---|---|
| `npm run typecheck` | `tsc -p tsconfig.json --noEmit` **and** `tsc -p tsconfig.domain.json --noEmit` | exit 0 |
| `npm run test` | Vitest: `tests/domain` (environment `node`, no jsdom), `tests/contracts`, `tests/integration` | exit 0, 0 failed |
| `npm run test:architecture` | Checker driven by `boundaries.json` on the real code **+** a run over `tests/architecture/fixtures/violations/*` expecting failures | real code: 0 violations; every negative fixture: ≥1 expected violation with the expected `ruleId` |
| `npm run build` | `vite build` of the browser entry (+ a separate server build) | exit 0; the bundle contains no `server/` strings and no `TWELVE_DATA_API_KEY` |

### `tsconfig.domain.json` (specification)

```jsonc
{
  "extends": "./tsconfig.base.json",
  "compilerOptions": { "lib": ["ES2022"], "types": [], "noEmit": true },
  "include": ["src/domain/**/*.ts"]
}
```

Important: the current root `tsconfig.json` has `"types": ["node"]` and a `lib` with `DOM`, which means the domain is compiled today with Node and DOM ambient types. A base config without `types`/DOM and separate projects are needed: domain (ES-only), browser (DOM), node (server/tests).

### Negative fixtures (minimum — each must **break** the checker)

| Fixture | Violation | Expected rule |
|---|---|---|
| `domain-imports-dom.ts` | `document.createElement` in `domain/charting` | R-04 |
| `domain-imports-adapter.ts` | `import … from '../../adapters/browser/canvas'` | R-01 |
| `research-imports-charting.ts` | `import type { ChartView } from '../charting'` | R-03 (type-only is caught too) |
| `deep-import.ts` | `import { x } from '../market-data/series-store'` from research | R-02 |
| `reexport-leak.ts` | `export * from '../../adapters/fixtures'` in domain | R-01 / R-12 |
| `dynamic-import.ts` | `await import('../../server/twelve-data')` from sdk | R-09 |
| `alias-import.ts` | `import … from '@adapters/browser'` via a `paths` alias in domain | R-12 |
| `cycle-a.ts` ↔ `cycle-b.ts` | mutual import | R-11 |
| `playground-deep.ts` | playground → `src/domain/research` | R-08 |
| `domain-date-now.ts` | `Date.now()` in domain | R-04 |

The fixtures live outside `src/` and are not part of the build; the checker runs on them with the same `boundaries.json`, substituting the root.

## 5. Portability (Flutter/Dart)

- The portable core = `domain/**` + `presentation/render-model` + `application/persistence` (migrations) + `contracts/wire`.
- Portability is backed **not** by folder names but by: (1) ES-only compilation of the domain, (2) no globals (R-04), (3) language-neutral golden JSON in `tests/golden/` with expected values computed independently of the implementation, (4) explicit units (`…Ms`, `…Pct`, `…Pp`, `TradingDate` as a string).
- A Dart implementation is out of scope for v0.1; portability may be claimed only as "the semantics are pinned down in golden JSON", not as "it works in Flutter".
