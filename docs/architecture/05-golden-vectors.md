# 05 · Golden vectors (language-neutral)

Status: **PROPOSED**; expected values were computed by hand / with exact rational arithmetic, **independently of the implementation** (contract §15.4). All data is synthetic **test** data (`synthetic: true`); since ADR-0011 the product itself shows only Twelve Data, so synthetic data lives only in tests. Files: [`golden/`](golden/). Tests load the JSON and compare with an absolute tolerance of `1e-9` (in `%`/`pp` units).

Purpose: the same JSON set is the specification for TypeScript now and for Dart/Flutter later. The implementation cannot "fit" the expectations: expected values change only through a review of this document.

| File | Cases | Invariants |
|---|---|---|
| [`calendar-xtst-2026q4.json`](golden/calendar-xtst-2026q4.json) | Explicit test calendar `XTST` (America/New_York, 09:30–16:00): weekends, holidays 2026-11-26 and 2026-12-25, early closes 2026-11-27 and 2026-12-24 (13:00 ET), DST transition 2026-11-01 | input for MD/RC; **not** an authoritative exchange calendar |
| [`market-data.json`](golden/market-data.json) | GV-MD-01…06: duplicate snapshot, provisional→final, observations in one bucket (late/duplicate/tie), stale observation, gap vs holiday, rejection of invalid bars | INV-MD-1…10 |
| [`charting.json`](golden/charting.json) | GV-CH-01…03: zoom under the cursor, resize, prepend | INV-CH-2…4 |
| [`research-anchor.json`](golden/research-anchor.json) | GV-RC-01…07: normalization and pp, MET-001 example, invalid bases, invariance under navigation, common base without the future, timeframe switch, comparison set validation | INV-RC-1…8 |
| [`research-events.json`](golden/research-events.json) | GV-EV-01…10: BMO/AMC/DMH, Saturday, holiday, early close, DST, DMH on a non-trading day, unknown, outside the calendar, missing bar, missing base | INV-RC-9…11 |
| [`persistence.json`](golden/persistence.json) | GV-PS-01…05: round trip, corrupt/incompatible/invalid/blocked/quota, host intent priority, instance isolation, no writes on hover/tick | INV-RC-13, ADR-0007 |
| [`adapter-swap.json`](golden/adapter-swap.json) | GV-AD-01…03: provider-shaped stub vs host manual ingestion produce identical domain bars; translation of earnings `time` into `EventTiming`; a late response of an old generation is dropped | ADR-0002, ADR-0009 |

## Key expected values (for a quick visual check)

- **Fixed anchor (GV-RC-01)**: base 2026-12-07, A = 100, B = 50. A: `0, +10, −1, +4.5 %`; B: `0, +2, +10, −2 %`; difference: `0, +8, −11, +6.5 pp`.
- **Common base with a shift (GV-RC-04)**: B has no bar on 2026-12-07. With `maxLookbackSlots = 0` → `no_common_base` with suggestion 2026-12-04 (never 2026-12-08). With `= 1` → base 2026-12-04 (A 95, B 40): A on 12-08 = 300/19 ≈ 15.789473684210526 %, B = 27.5 %.
- **Timeframe (GV-RC-05)**: daily anchor 2026-12-08 → 1h = `exact` (close at 21:00Z = 110). Intraday anchor 11:30 ET → 1day = `coarsened`, suggestion 2026-12-07, **not applied** without confirmation.
- **Events**: BMO Mon 11-30 → base Fri 11-27, reaction 11-30. AMC Wed 11-25 → reaction Fri 11-27 (11-26 is a holiday). AMC Fri 12-11 → Mon 12-14. BMO Sat 12-12 → base 12-11, reaction 12-14. DMH Tue 12-08 → base 12-07, `mixedSession`. DMH on the 11-26 holiday → `timing_inconsistent`. AMC Fri 10-30 → Mon 11-02, the open moves from 13:30Z to 14:30Z. AMC Thu 12-24 → Mon 12-28.
- **Trajectory with a gap (GV-EV-09)**: base 200 → `k: −1…3 = 0, +5, null, −5, +2.5 %`.
- **Observations (GV-MD-03)**: 1min bucket 2026-12-08T15:00Z → `O 100, H 102, L 99, C 102, V null, provisional`; outcomes `opened, updated, updated, duplicateIgnored, updated`.
- **Zoom (GV-CH-01)**: window `K50 + 0.0, span 50`, width 1000, cursor at 510 px, ×2 → `K62 + 0.75, span 25`; K75 stays at 510 px.

## What the golden set does **not** cover (separate tests)

- UI/browser behaviour (touch, keyboard, focus, Retina, no idle redraws) — browser/integration tests; they check behaviour, not financial formulas.
- Real Twelve Data — a separate gate, only with an authorized key; stub results are not proof of integration.
- Performance and memory — measured, not assumed.
