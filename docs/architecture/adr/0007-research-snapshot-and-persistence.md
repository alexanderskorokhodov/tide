# ADR-0007 · Research snapshot: versioned JSON, migrations, restore through the aggregate

- Status: **Proposed** · 2026-12-13
- Requirement: spec §10, §13 (getSnapshot/restoreSnapshot); contract §8, §15.2; workspace §17.1/17.4; UXE-018/020

## Decision
1. `ResearchSnapshot = {schema: "tide.research", version, scope, research: ResearchState, view: {viewport (domain keys), chartType, priceScaleMode, panels}}`. No bars, ticks, secrets, pixels, indices. Target ≤ 64 KiB (workspace contract §17.4, a budget to verify).
2. `application/persistence`: `migrate(unknown) → Result<Latest>` — a chain of pure functions `vN → vN+1`; unknown/future version → `incompatible_schema`.
3. Restore = `ResearchSession.restore(state)` + `ChartView` from the viewport: the same invariants as for commands; on any error — defaults **entirely** + `persistenceUnavailable{reason}`; no partial application.
4. Priority: forced host intent → explicit initial intent → compatible saved snapshot → defaults (opening DEMOB from the host does not restore DEMOA).
5. Writes: after a committed command/gesture and on `visibilitychange: hidden`, with debounce (initial value 250 ms — a parameter to be measured, not an SLA). Never on pointermove/tick/frame.
6. `StoragePort` returns a `Result`; blocked/quota → the chart keeps working, save status is `limited`. Key = host-provided `SnapshotScope`; `localStorage.clear()` is forbidden.
7. The snapshot schema is **not** the domain model and lives outside `domain/`.

## Alternatives
- Storing `ResolvedBase`/return values — faster restore, but goes stale when history is reconciled; only the intent is stored.
- IndexedDB history cache — opt-in later (contract §8).

## Failure criterion
GV-PS-01…05 fail; snapshot size > 64 KiB for a typical research session; a storage write on hover.
