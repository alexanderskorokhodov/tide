# Tide Local Prototype v0.1 — architecture package (high-level design)

Status: **PROPOSED · design-only · 2026-12-13**. These are design decisions, not implementation results: this package itself does not claim that tests pass, and portability has not been proven by execution. Implementation is done by a separate session in the same working directory; this package does not modify `src/`.

Claim-strength labels (doctrine): **DOCUMENTED** — taken from a source; **PROPOSED** — a design decision; **OBSERVED** — measured (none in this package).

## Contents

| Document | What it contains |
|---|---|
| [01-context-map.md](01-context-map.md) | 3 domain contexts + 2 supporting ones, DDD relationships (ACL, OHS, Published Language, Customer/Supplier, Conformist, Separate Ways, Shared Kernel), data ownership, command flows |
| [02-ubiquitous-language.md](02-ubiquitous-language.md) | Glossary per context with units and forbidden terms ("impact", "abnormal return", "total return", "live" for stale data…) |
| [03-domain-model.md](03-domain-model.md) | Aggregates `SeriesStore`, `ChartView`, `ResearchSession`; value objects; domain services; 40+ `INV-*` invariants with owner and test; use cases; ports |
| [04-dependency-rules.md](04-dependency-rules.md) + [boundaries.json](boundaries.json) | Target module layout, graph and matrix of allowed dependencies, rules R-01…R-14, mandatory commands, negative fixtures, `tsconfig.domain.json` specification |
| [05-golden-vectors.md](05-golden-vectors.md) + [golden/](golden/) | Language-neutral JSON vectors with independently computed expectations (MD, CH, RC-anchor, RC-events, persistence, adapter swap) + an explicit test calendar |
| [06-gap-analysis.md](06-gap-analysis.md) | Comparison of the current `src/` with the target architecture, migration order, open questions |
| [adr/](adr/) | ADR-0001…0011 (decision, alternatives, cost, failure criterion) |

### ADRs

| # | Decision |
|---|---|
| [0001](adr/0001-modular-monolith-bounded-contexts.md) | Modular monolith: Market Data, Charting, Research & Comparison; supporting — Data Runtime, Host/Presentation/Persistence |
| [0002](adr/0002-ports-and-adapters-sdk-composition-root.md) | Ports & Adapters, SDK as composition root, Twelve Data ACL on a loopback server, wire contract |
| [0003](adr/0003-explicit-time-model-and-calendar.md) | `UtcMillis` ≠ `TradingDate`; calendar as explicit data; no `Intl` in the domain |
| [0004](adr/0004-fixed-anchor-semantics.md) | Anchor intent, common base never from the future, shift policy defaults to 0, timeframe switch with an explanation |
| [0005](adr/0005-event-clock-and-alignment.md) | Sessions −1/0/+k from the calendar; BMO/AMC/DMH/unknown; each event has its own base |
| [0006](adr/0006-series-store-merge-policy.md) | Bar identity, final vs provisional, late/duplicate/tie-break, reconcile, gaps |
| [0007](adr/0007-research-snapshot-and-persistence.md) | Versioned snapshot, migrations, restore through the aggregate, host intent priority, writes only on commit |
| [0008](adr/0008-architecture-fitness-functions.md) | Own checker on the TypeScript Compiler API (no new dependencies) + negative fixtures |
| [0009](adr/0009-data-runtime-generations-and-status.md) | Generation guard, leases, reconnect, two status axes, idempotent destroy |
| [0010](adr/0010-rendering-as-adapter.md) | RenderModel (pure, portable) → Canvas (draws only), no idle frames |
| [0011](adr/0011-remove-fixture-mode.md) | **Accepted (owner):** Fixture Mode removed; Twelve Data is the only product data source; synthetic data only in tests |
| [0012](adr/0012-loading-engine-fast-first-show.md) | Loading engine: minimal Time-to-First-Show — staged loading (S0 cache head … S6 prefetch), immutable body / mutable tail segments, credit lanes P0…P4 in the server governor, calendar-aware freshness |
| [0014](adr/0014-render-layers-update-classifier-data-runtime.md) | Four render layers with independent invalidation (no idle loop, partial tail repaint); pure update classifier (append/replace/duplicate/late/reconcile/reject); bounded history cache + SWR + coalescing/cancellation; replaceable renderer contract; measured Canvas 2D → Worker/WebGL/WASM NO-GO; read-only `getAnalytics()` |
| [0015](adr/0015-second-resolution-receipt-bars.md) | Second-resolution charts `1s`/`5s`/`15s`: bars keyed by Tide **receipt** time (the stream stamps whole minutes), live only, never reconciled/cached, bounded store, separate anchor clock |
| [0016](adr/0016-ui-localization.md) | UI localization: `en` (default, source of keys) + `ru` catalogs in `src/sdk/i18n`, `locale: 'auto'` from `navigator.languages` (fallback English) or an explicit tag, `messages` overrides/extra languages; domain returns codes, SDK words them; Intl formatting follows the resolved tag |

## Requirements traceability

| Requirement (spec / contract) | Covered by |
|---|---|
| Spec §12.1: context map, ubiquitous language | 01, 02 |
| Spec §12.1: value objects, entities, invariants, domain services | 03 (`INV-*`), ADR-0004/0005/0006 |
| Spec §12.1: separate responsibilities of SeriesStore / ResearchSession / ChartView | 03 §2–4, rule R-03 |
| Spec §12.1: domain ↛ DOM/Canvas/Node/network/storage/SDK | R-01, R-04, R-05, `tsconfig.domain.json` |
| Spec §12.1: test:architecture on resolved imports, aliases, re-exports, dynamic imports, cycles, negative fixture | ADR-0008, 04 §3–4 |
| Spec §12.1: browser entry ↛ server adapter | R-09, ADR-0002 |
| Spec §12.1: golden — anchor under zoom/pan/resize/prepend/timeframe, common base, no future base | GV-RC-01…05, GV-CH-01…03 |
| Spec §12.1: golden — BMO/AMC/holidays/DST/unknown/missing | GV-EV-01…10 |
| Spec §12.1: golden — merge/dedupe/late/reconcile | GV-MD-01…06 |
| Spec §12.1: golden — snapshot/migration, independent instances | GV-PS-01…05 |
| Spec §12.1: adapter replacement without domain changes | GV-AD-01/02, ADR-0002 |
| Spec §7: Fixed Anchor Compare | ADR-0004, INV-RC-1…6 |
| Spec §8: Event Compare, alignment rules | ADR-0005, INV-RC-7…12 |
| Spec §10: Research Continuity | ADR-0007 |
| Spec §11: Twelve Data mode, key on the server (Fixture Mode **dropped by owner decision**) | ADR-0002, ADR-0009, ADR-0011 |
| Spec §16: "works without external sources in Fixture Mode" | **Consciously dropped** — ADR-0011 |
| Spec §13: public API and semantic events | 01 §2 (OHS), 02 (SemanticEvent), 03 §5 |
| Spec §16: no stale responses, destroy, multiple instances | ADR-0009, GV-AD-03, GV-PS-04 |
| Flutter/Dart portability | 04 §5, golden JSON, ADR-0003, ADR-0010 |

## Sources (read 2026-12-13, read-only)

- Spec: `personal-operations/projects/tide/local-prototype-v0.1-prompt.md@3b662e1`
- Architecture contract and §15: `intelligence/architecture/market-chart-addon-v0.1.md@03fee7f`
- Workspace capabilities: `intelligence/architecture/tide-workspace-capabilities-v0.1.md@main`
- UX contract: `interface-intelligence/applications/tide-capabilities-v0.1.md@main`
- Engineering doctrine: `intelligence/philosophy/engineering-doctrine.md@main`
- Decision history: `personal-operations/projects/tide/history/2026-12-13-event-compare-local-prototype-chat.md@daa64ec`; decision `@60736410`
- Research: MET `@33031eb`, UXE `@500b054`, API (API-001…068) `@main`; ANA/CMP/INT/CNT/TRU/EMB/EVT/GAP — via the decision and the synthesis, not re-read in full.

Resolved source contradiction: workspace contract §9.2 deferred counting "N trading sessions"; the local spec §8 requires it → ADR-0005 (only with an explicit calendar, otherwise a refusal with a reason).

## Relation to `ARCHITECTURE.md`

Spec §18 requires a local `ARCHITECTURE.md`. This folder is its detailed part; the root one (or `docs/ARCHITECTURE.md`, already referenced from `src/core/types.ts`) should link here and contain the actual gate results after implementation. To avoid conflicts with the implementation session, this package does not create `ARCHITECTURE.md` itself.
