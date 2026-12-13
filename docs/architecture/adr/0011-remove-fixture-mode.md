# ADR-0011 · Remove Fixture Mode: Twelve Data is the only product data source

- Status: **Accepted** (owner decision, 2026-12-13) · reversible
- Supersedes: the "Local Fixture Mode" part of spec §11 and the acceptance item "works without external sources in Fixture Mode" (spec §16); ADR-0002 decision item 2 (`adapters/fixtures` as a product data source)
- Implemented in: commit `5df6bb3` "Remove demo mode: Twelve Data is the only data source" (local, not pushed)

## Context
The spec required two independent data modes: a deterministic Local Fixture Mode (primary for development, labelled Demo Data) and an optional Twelve Data Mode. A Twelve Data key is now available locally, and the owner decided that the prototype should show only real market data. Synthetic data in the product UI, even when labelled, is no longer wanted.

## Decision
1. The product (SDK + playground) has one data source: Twelve Data via the loopback server adapter (`server/twelveDataAdapter.ts`). The key lives only in the server env (`.env.local`). Without a key the page explains how to add one, and **does not fall back to synthetic data**.
2. The fixture generator, `FixtureSource`, the Demo Data badge and the replay UI are removed from `src/` and `playground/`.
3. **Synthetic data remains allowed only in tests.** Golden JSON vectors (`docs/architecture/golden/`) and provider-shaped stubs (`fetch` stubs in `tests/data.test.ts`) are test inputs, not a product mode. `provenance.source = "fixture-demo"` in golden files now means "test data".
4. **Adapter replaceability (spec §12.1) is proven by two paths instead of a fixture adapter:**
   - a provider-shaped stub through the same `HistoryPort`/`EventsPort` (no network);
   - manual ingestion by the host (`setHistory` + `pushLiveUpdate` in `playground/harness.ts`) — a second, independent source feeding the same domain.
   GV-AD-01 compares these two paths: identical domain bars, identical normalized results, zero domain changes.
5. **Fault scenarios** (duplicate, out-of-order, disconnect) are reproduced on real ticks by the host harness (repeat the last tick, hold back the next tick, destroy/reconnect), and deterministically in unit tests. Gaps and reconnect repair are tested with stubs, not with a scripted product stream.
6. Calendar: a static NYSE table for 2020–2027 (`src/data/calendars.ts`) acts as the `CalendarPort` adapter (ADR-0003). It is adapter data, not domain logic.
7. The `adapters/fixtures` module stays in `boundaries.json` as a slot for in-memory test doubles (the negative fixtures use it as an import target). `src/sdk/fixtures.ts` is no longer a public entry.

## Alternatives
- **Keep Fixture Mode as the default and Twelve Data as optional (original spec).** Fully offline and deterministic, but it shows synthetic prices in the product, which the owner rejected.
- **Keep Fixture Mode as a hidden dev-only switch.** Cheap, but it brings back a second product mode to maintain and a risk of synthetic data appearing in a demo.
- **Record/replay of real Twelve Data responses.** Deterministic and real, but redistribution/caching rights for recorded data are unverified (API-040); not done.

## Cost and consequences
- The prototype **does not work offline or without a key**. The spec §16 criterion "works without external sources" is consciously dropped.
- The free plan allows about 8 requests/min: the server adapter caches, coalesces and queues requests, so data can arrive with up to a minute of delay. UX checks depend on market hours (US equities are closed on weekends; BTC/USD is used for the live stream).
- Manual and UI checks are not bit-for-bit reproducible across days, because real data changes. Reproducibility is carried by the golden and stub tests.
- Live-stream fault injection depends on real ticks arriving.

## Failure criterion (falsification)
Revisit this ADR if any of the following happens:
- demo/UI checks are regularly blocked by the request budget, market closures or a missing key;
- a defect found in manual testing cannot be reproduced deterministically with stubs or golden vectors;
- the hackathon submission requires an offline-runnable demo.

In that case, add a replay adapter of **recorded real responses** (after the licence check, API-040), not synthetic prices.
