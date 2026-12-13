# ADR-0005 · Event clock: alignment by calendar trading sessions

- Status: **Proposed** · 2026-12-13
- Requirement: spec §8 (time anchoring rules); MET-002/011; API-014/029; UXE-024–027; decision "CONDITIONAL GO Event Compare"
- Resolved contradiction: workspace contract §9.2 deferred "N trading sessions" until a reliable calendar exists; the later local spec §8 requires sessions −1/0/+k. Decision: sessions are counted **only** when a `SessionCalendar` is passed explicitly; without one — `Unalignable(calendar_unknown)`, no counting "by arrived bars".

## Decision
1. `EventRef{date: TradingDate, timing: bmo|amc|dmh|unknown}`; the exact publication instant is not invented (`EventPrecision = sessionTimed`).
2. Alignment table (`alignEvent`):
   - `bmo`: base = `prevSession(date)`, reaction = `date` (if a trading day) otherwise `nextSession(date)`;
   - `amc`: base = `date` (if a trading day) otherwise `prevSession(date)`, reaction = `nextSession(date)`;
   - `dmh`: base = `prevSession(date)`, reaction = `date`, `mixedSession = true`; `dmh` on a non-trading day is contradictory data → `Unalignable(timing_inconsistent)` (already done this way in the current `src/core/events.ts`);
   - `unknown`: `Unalignable(timing_unknown)` — the marker is visible but is not included in the comparison.
3. `SessionOffset k` is taken from the calendar; no bar → a `null` point and a visible gap; no base bar → `base_missing` with no fallback to an earlier close.
4. Each event is normalized to its **own** base; the `EventWindow` is the same for all; Event Compare v0.1 runs on a `1day` series regardless of the main chart's interval.
5. Previous events are selected **manually** (same instrument, same type, strictly earlier, ≤ 3). Automatic analog search — NO GO.
6. Displayed metrics: change at session 0 and at the end of the window, trajectory. No "impact", "abnormal", p-values.

## Alternatives
- Elapsed-time axis (workspace §9.2) — honest without a calendar, but for daily earnings comparison it answers "what happened in the next session" worse and contradicts spec §8.
- Counting sessions by arrived bars — cheap, but a data gap silently shifts k.
- Minute-level alignment — requires a confirmed publication time (API-029/064), out of scope for v0.1.

## Cost
A calendar is needed for the whole range of compared events (v0.1: a static exchange table; in tests — the explicit golden calendar; later — provider access).

## Failure criterion
Any GV-EV-* fails, or running the tests with a different system TZ changes the result.
