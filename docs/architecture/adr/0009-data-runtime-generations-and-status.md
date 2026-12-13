# ADR-0009 · Data Runtime: generation guard, leases, two status axes

- Status: **Proposed** · 2026-12-13
- Requirement: spec §6 (lazy history, incremental last bar), §11, §16 (no stale responses, destroy, multiple instances); contract §9, §11, §12

## Decision
1. Each request receives the `generation` of the context `(instanceId, primarySeriesKey)`; changing the instrument/interval increments the generation and calls `abort()` on old requests; a late response is discarded before the use case is invoked (GV-AD-03).
2. Lazy loading: the loader computes missing ranges from `CoverageMap` + prefetch, coalesces identical requests, limits concurrency; prepend does not move the viewport (INV-CH-4).
3. `StreamPort.subscribe → Lease`; the data source keeps a ref-count; an instance's `destroy()` releases only its own leases; a shared source closes the subscription when the last consumer leaves.
4. Reconnect: bounded exponential backoff + jitter via `SchedulerPort`; after reconnect — a history request overlapping the last reconciled segment; `GapRecord(stream_gap)` until a confirmed repair.
5. Statuses: `TransportStatus` and `DataStatus` are independent axes, published via the SDK `statusChanged`; open socket ≠ fresh data; the product shows only real Twelve Data (ADR-0011), so data status must state delays and closed sessions honestly.
6. `destroy()` is idempotent: destroyed flag, abort requests, cancel timers/RAF/debounce, unsubscribe observers/listeners, release leases; after destroy any callbacks are no-ops. Diagnostics shows resource counters.

## Alternatives
- Last-response-wins without generation — yields "old prices under a new ticker".
- SharedWorker/cross-tab coordinator — not needed in v0.1 (contract §12).

## Failure criterion
After 100 create/destroy cycles diagnostics shows non-zero own timers/listeners/leases; GV-AD-03 fails.
