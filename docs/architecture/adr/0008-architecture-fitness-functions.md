# ADR-0008 · Architecture as executable acceptance: a custom checker on the TypeScript Compiler API

- Status: **Proposed** · 2026-12-13
- Requirement: spec §12.1 (static test on resolved imports, cycles, negative fixture, domain ES-only), contract §15.4 ("small import checker", "no new dependencies just to implement DDD")

## Decision
1. `tests/architecture/checker.ts` uses the already installed `typescript`: `ts.createProgram` + `ts.resolveModuleName` with the real `compilerOptions` (including `paths`). It traverses `ImportDeclaration` (incl. `import type`), `ExportDeclaration` with `moduleSpecifier`, `ImportTypeNode`, `CallExpression` `import()`/`require()`.
2. Rules are read from `docs/architecture/boundaries.json` (a single source of truth for the document and the test). Checks R-01…R-14 from [04-dependency-rules](../04-dependency-rules.md); an unresolvable import is a violation.
3. Cycles — Tarjan SCC on the file and module graphs.
4. Globals bans — an AST scan of identifiers in domain/application/contracts/render-model + a separate `tsconfig.domain.json` (`lib: ["ES2022"]`, `types: []`).
5. Negative fixtures in `tests/architecture/fixtures/violations/` — each must produce the expected `ruleId`; if the checker misses them, `test:architecture` fails.
6. Browser graph: traversal from `browserEntries`; reachability of `server/**` or `node:*` is a violation; additionally, the built bundle is checked for the absence of `server/` and of the key's env variable name.
7. Weakening rules to get a green run is forbidden; exceptions only via an entry in `boundaries.json` with a reference to an ADR.

## Alternatives
- dependency-cruiser / eslint-plugin-boundaries — mature, but a new dependency just for DDD (the contract forbids "just to implement DDD"), and TS resolution is still needed.
- grep over paths — does not catch aliases, re-exports, dynamic imports (the spec explicitly requires this).

## Cost
~300–400 lines of checker plus its own tests.

## Failure criterion
At least one negative fixture passes without a violation; or the checker passes when `boundaries.json` is deleted (it must fail).
