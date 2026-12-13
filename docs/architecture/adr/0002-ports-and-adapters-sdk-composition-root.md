# ADR-0002 · Ports & Adapters, SDK as composition root, ACL for the provider

- Status: **Proposed** · 2026-12-13 · items 2 and 4 amended by [ADR-0011](0011-remove-fixture-mode.md) (Fixture Mode removed)
- Requirement: spec §11, §12, §12.1, §13; contract §2, §7, §15.3; API-010 (key on the server only)

## Decision
1. Ports (`HistoryPort`, `StreamPort`, `EventsPort`, `CalendarPort`, `ClockPort`, `SchedulerPort`, `StoragePort`, `DiagnosticsPort`) are declared in `application/ports` and typed with domain VOs.
2. Adapters: `adapters/http-client` (browser ACL: wire → domain; Twelve Data via the local server is the only product data source, ADR-0011), `adapters/fixtures` (in-memory test doubles only, never a product mode), `adapters/browser` (Canvas, pointer/keyboard/touch, ResizeObserver, localStorage, RAF).
3. `server/` (Node, `127.0.0.1` only) — ACL Twelve Data → `contracts/wire` v1. The key is read from the server process env, is not logged, and does not end up in responses or the bundle.
4. `src/sdk/index.ts` is the only place where concrete adapters are assembled (composition root) and the only browser entry, together with `sdk/diagnostics.ts`. Playground is a host and uses only these.
5. A single series has a single ingestion owner: `auto` (data source) or `manual` (`setHistory`/`pushLiveUpdate`); switching is an explicit command.

## Alternatives
- Fixture as a "mode" inside the domain (`if (source==='fixture')`) — rejected: domain logic would depend on the source.
- Direct WS to Twelve Data from the browser with the key — acceptable only as a BYOK experiment (contract §3), not used in v0.1: the key would become accessible to the page.
- A separate DI container library — not needed, manual assembly in `createTide`.

## Cost
Two ACLs (server, browser) and a wire contract; duplicated validation at the domain entry — deliberate (trust boundary).

## Failure criterion
GV-AD-01 shows that switching between a provider-shaped stub and manual host ingestion (`setHistory`/`pushLiveUpdate`) requires editing at least one file in `src/domain/**`; or the browser bundle contains `server/` code.
