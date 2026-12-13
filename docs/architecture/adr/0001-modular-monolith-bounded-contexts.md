# ADR-0001 · Modular monolith with three domain contexts

- Status: **Proposed** · 2026-12-13 · reversible
- Requirement: spec §12.1 (context map, one modular project), contract §15.1, doctrine P-01, P-06

## Context
DDD boundaries are needed from the first iteration, but without microservices and without "folders just for the name". The current `src/core/` mixes series storage, scales, normalization, event alignment and schema snapshot in a single space: invariants have no single owner, and an import `core/events.ts → core/series.ts` cannot be distinguished from a forbidden one.

## Decision
One package, one `package.json`, logical modules `src/domain/{shared,market-data,charting,research}` with public `index.ts`. Data Runtime and Host/Presentation/Persistence are supporting responsibilities (application + adapters), not domain contexts. Charting and Research do not import each other.

## Alternatives
1. **Layered core/render/data layout (as now)** — simpler, but does not express invariant ownership (anchor vs viewport) and does not allow statically checking "viewport does not change the meaning of the comparison".
2. **Workspaces/npm packages per context** — physical isolation, but extra build/versioning without measured benefit (P-06).
3. **A single "Chart" context** — minimum code, but Research rules (the product's main differentiator) dissolve into geometry.

## Cost
Public index files, slightly more imports, a rule matrix in `boundaries.json`.

## Failure criterion (falsification)
If after 2 iterations the MD/CH/RC split has not caught a single violation in `test:architecture` and has not reduced rule duplication, but has added > 15 % boilerplate files (re-export only) — collapse the physical structure while keeping invariant ownership and the inward rule.
