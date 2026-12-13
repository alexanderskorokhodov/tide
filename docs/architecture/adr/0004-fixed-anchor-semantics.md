# ADR-0004 · Fixed Anchor semantics: intent, common base, timeframe change

- Status: **Proposed** · 2026-12-13
- Requirement: spec §7; contract §15.4 (golden); MET-001/003; GAP-001, CMP-004/017/022/026, UXE-001/002; workspace §9.1

## Decision
1. `ResearchSession` stores the **`AnchorIntent`** (what the user selected: the close of a trading date or the close of an intraday bar), not an index and not a pixel. `ResolvedBase` is computed by the `resolveCommonBase` function and is not stored in the snapshot.
2. Formula: `R_t = 100·(P_t / P_base − 1)` in `Percent`; the difference is `R_a − R_b` in `PercentagePoints`, labeled "return difference", not "abnormal/excess return".
3. **Common base**: the last calendar slot `≤ intent` where all series have a valid bar; backward search is bounded by `CommonBasePolicy.maxLookbackSlots` (default **0**). Forward — never. On failure, `NoCommonBase` with a hint pointing to the nearest earlier common base; the UI shows an explanation and a "use <date>" action.
4. Pan/zoom/resize/prepend do not recompute the base (the code path is not invoked). Recomputation happens only when the intent, the set, the interval or the revision of the base bar changes (`base_revised` — a visible notification).
5. **Timeframe change**: `anchorRepresentation(intent, newInterval, calendar)`:
   - `exact` — the base close instant coincides with the close of a bar in the new interval (daily → intraday: close of the session's last intraday bar = session close);
   - `coarsened{explanation, suggestion}` — an intraday intent on daily; **not applied silently**, the comparison is in `needs_confirmation` status;
   - `unavailable{reason}` — no data/calendar.
6. v0.1: only series with identical `SessionPolicy`, `AdjustmentPolicy`, `currency` are compared; otherwise `incomparable` with a reason (MET-011: no silent currency mixing).

7. **Closed market at the base instant** (amendment 2026-12-13, owner request: "days without trading are normal and must not disable the function"). The base is the price *observable at the anchor instant*. For a series whose market has no session at that instant (weekend, holiday, overnight), that price is its last close before the instant (`commonBase(…, ClosedMarketPolicy)` → `asOf[k]`; for the primary `resolveAnchor` → `{ asOf: true }` via `lastClosedBar`). It is applied automatically because it is not a shift: no session means no bar can exist, and the value is a real observation, so nothing is fabricated or carried into bars. It is shown explicitly (info notice + legend: "AAPL — close пт, 11 дек., 16:00 — последнее закрытие до базы") and exported (`getAnalytics().comparison.series[k].baseBar / baseAsOf`). Conditions, all required: the series' calendar is known; its market is closed at the instant; the as-of bar closed at or before the instant (no look-ahead); no expected bar of that series is missing between it and the instant. A missing bar **inside** the series' session is still a gap → `NoCommonBase` + suggestion (point 3, GV-RC-04 unchanged). Tests: `tests/anchorClosedMarket.test.ts`.

## Alternatives
- Base = first visible point (TradingView/Highcharts) — exactly the gap Tide closes.
- Automatic backward shift of the base by up to 10 bars (current `commonBase(maxBack = 10)`) — convenient, but changes the meaning without user consent; allowed only as an explicit policy that shows the actual date.
- Treat a closed market like a data gap (previous behaviour: "Нет общей базы … нет бара: AAPL, MSFT") — disables comparison every weekend/night for a 24×7 primary; rejected by the owner.
- Log-return scale (MET-001 variant G) — deferred; v0.1 uses a simple percentage per spec §7.

## Cost
Additional UI state `needs_confirmation` and hints.

## Failure criterion
Any of GV-RC-02…05 fails; or division by the base is found in presentation/adapters (rule R-14).
