# ADR-0006 · SeriesStore: bar identity, merge/dedupe/late/reconcile

- Status: **Proposed** · 2026-12-13
- Requirement: spec §6, §11, §16; contract §9, §10, §11; API-010/011 (no sequence in WS), hackathon README (duplicates, gaps, out-of-order)

## Decision
1. Aggregate per `SeriesKey`; uniqueness by `BarKey`; ordering; `revision` is monotonic; only an immutable `SeriesReadModel` is exposed.
2. History: idempotent upsert; final replaces provisional; provisional does not replace final.
3. Observation → only the provisional bar of its own bucket within `lateWindowBuckets` (default 1): open/close by `observedAt` with tie-break `arrivalSeq` (a local rule, documented as non-exchange ordering); high/low — extremes; `volume = null`; `dayVolume` is not summed. An exact copy of an observation — `duplicateIgnored`.
4. Observation into a final bar or older than the window → `staleNeedsReconcile(range)`; application schedules a bounded targeted reconcile via `HistoryPort`.
5. Calendar gaps → `GapRecord`; a closed market is not a gap; no fake candles/zero volumes.
6. Stale responses are filtered out by **application** (generation guard), not by the store: the store does not know about network requests.

## Alternatives
- Deduplication by timestamp — wrong for WS without sequence (contract §10: a matching timestamp does not prove a duplicate).
- Event-sourcing a tick journal — excessive (contract §15.2, P-06).

## Cost
Provisional bars are visually distinct and are periodically reconciled against history (REST budget).

## Failure criterion
GV-MD-01…06 fail; re-delivering ticks with duplicates/out-of-order (unit stubs or the host harness on real ticks) increases the number of bars.
