# ADR-0003 · Explicit time model: UtcMillis ≠ TradingDate, calendar as input data

- Status: **Proposed** · 2026-12-13
- Requirement: contract §10, §15.2 ("trading date is not a UTC instant"), §15.3 (time/calendar are explicit inputs); MET-002/011; API-006, API-028–032; UXE-024/025

## Context
Twelve Data returns intraday `datetime` as the bar open in the selected zone, and daily as an exchange-local date. The current prototype stores both kinds in the same `Bar.t: number` (UTC-ms or "date key = Date.UTC(y,m,d)"), distinguishing them by a comment — the type does not protect against mixing them. `core/time.ts` calls `Intl.DateTimeFormat` inside the core: the browser's tz database becomes an implicit domain dependency and does not port to Dart without a tz package.

## Decision
1. Shared Kernel: `UtcMillis` (integer ms) and `TradingDate` (`YYYY-MM-DD`) are distinct branded types. `BarKey` is a discriminated union `intraday{open}` | `dated{date}`.
2. `SessionCalendar` is an immutable value built from a `CalendarSpec` (zone + list of sessions with precomputed `openUtcMs/closeUtcMs` + holidays) for a range. The domain does not compute DST or holidays and does not call `Intl`.
3. `CalendarPort` returns a `CalendarSpec`. Implementations: a static adapter based on explicit tables (v0.1: NYSE 2020–2027 in `src/data/calendars.ts`, ADR-0011), the explicit test calendar in golden vectors, later — the provider. The adapter may use `Intl` to generate the table.
4. Outside calendar coverage → `outside_calendar_range`; no calendar → `calendar_unknown`. The market is not declared closed without a calendar.
5. Wire and snapshot: `…UtcMs` numbers and `YYYY-MM-DD` strings; no `Date` objects anywhere in the domain.

## Alternatives
- A single `number` + convention (current): cheap, but the "date as UTC midnight" error is not caught by the compiler.
- Temporal API: still needs a polyfill in some 2026 browsers; again an implicit platform dependency.
- An NYSE calendar built into the domain: goes stale easily (MET-S009: trading hours changes), violates "calendar is an explicit input".

## Cost
A calendar table generator is needed in the adapter; the calendar range must be loaded together with history.

## Failure criterion
Golden GV-EV-06 (DST) or GV-MD-05 (holiday) passes only when the Mac system TZ = America/New_York (check: running the tests with `TZ=UTC` and `TZ=Asia/Tokyo` must produce identical results).
