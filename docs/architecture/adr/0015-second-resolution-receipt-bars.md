# ADR-0015 · Second-resolution charts: receipt-time bars (`1s`, `5s`, `15s`)

- Status: **Proposed** · 2026-12-13 · reversible
- Scope: three chart intervals below one minute — `1s`, `5s`, `15s` — formed locally from the live price stream; their time basis, admission rules, history/reload behaviour, memory bound and how they meet the rest of the chart (anchor, compare, gaps, signal markers).
- Independent of: ADR-0013 (Signal Engine). The engine never reads these bars and its semantics are unchanged; second bars only reuse its clock vocabulary (`ReceivedAt`, `SourceResolution`).
- Builds on: ADR-0003 (explicit time model), ADR-0006/0014 (series store, update classifier), ADR-0011 (no synthetic data).

## Context
The product direction wants charts that move every second, not every minute. Two facts decide what can honestly be drawn:

**Measured on 2026-12-13 on `/api/td/stream` (local Twelve Data adapter), 60 s per symbol:**

| Symbol | Prices | Distinct source stamps | Stamps that are whole minutes | Receipt spacing p10 / p50 / p90 / max | Max prices in one receipt-second | Delivery lag (receipt − stamp) |
|---|---|---|---|---|---|---|
| BTC/USD | 57 | 2 | 57 / 57 | 0.76 / 1.0 / 1.3 / 2.2 s | 1 | 1.1 … 59.3 s |
| ETH/USD | 29 | 2 | 29 / 29 | 0.82 / 1.3 / 5.0 / 8.1 s | 1 | 3.1 … 59.3 s |

(Re-confirms the ADR-0013 measurement of the same day.) The provider stamps **every** stream price with a whole minute. A source stamp therefore cannot place a price inside a second, five seconds or fifteen seconds; a "1s bar keyed by source time" would put all ~60 prices of a minute into the bar at `:00`. Spreading them over the minute by arrival order would invent times (ADR-0011).

Twelve Data REST has no bars below one minute, so there is no history for these intervals.

## Decision

### 1. Time basis: receipt time, labelled as such
A second bar's key is the instant **Tide received** the price, not a market instant:

- `ReceivedAt` R = host wall clock when the SDK handles the observation, kept monotonic per series (a clock step back is clamped to the previous R — the same rule as ADR-0013 §4).
- Bar key `t = floor(R / step) · step` (UTC ms; `step` = 1 000, 5 000, 15 000). Steps divide a minute, so keys align with wall-clock seconds.
- These intervals are called **receipt intervals** (`RECEIPT_INTERVALS`, `isReceiptInterval`). They are full members of `Interval` (axis, crosshair, compare and the interval switcher treat them like other intraday intervals), but no code path may mix a receipt-time key with a source-time key (§5).
- The basis stays receipt time even when a source stamps with seconds: a series never changes its time basis while it is streaming, and receipt order is the only order every source has. A source-time second basis, if a provider ever offers it with history, would be a new interval family and a new ADR.
- UI: the bar time shows seconds and says "получено" (received); the first notice on a receipt interval states that the time is Tide's receipt time and that there is no history. Never "exchange time", never "trade".

### 2. Admission of an observation into a receipt bar
Evaluated in order for each observation (R, S = source stamp, P = price):

| Check | Rule | Outcome |
|---|---|---|
| Price | finite and > 0, S finite | else `reject` (`invalid-price`) |
| Session | the regular session must be open at S (the same calendar rule as the bar classifier) | else `reject` (`outside-session`) |
| Order | S ≥ latest accepted S of the series | else refused `out-of-order` (a delayed delivery must not land in the current receipt bucket) |
| Freshness | `R − S ≤ maxAge + resolution` and `S − R ≤ maxAge` (`maxAge` 10 s; `resolution` 60 000 ms while every accepted stamp is a whole minute, else 1 000 ms) | else refused `stale` / `clock-skew` |
| Bucket | `t` > last key → new provisional bar O=H=L=C=P; `t` = last key → H/L extend, C = P (arrival order) | `append` / `replace` |

- A repeated (S, P) is a **real observation**, not a duplicate: with minute stamps the same price comes back within a stamp (ADR-0013 §2 measurement). It changes nothing but the close order.
- Volume is `null` (unknown): `dayVolume` is cumulative and never summed.
- Every receipt bar is `provisional: true` forever. There is no official version to reconcile with.
- **Honest limit:** with minute stamps a price may legitimately be up to 60 s + `maxAge` old when it arrives, and the stream gives no way to tell a 2 s delay from a 50 s one inside that bound. A receipt bar therefore says "these prices reached Tide in this second", not "the market traded at these prices in this second". The measured lag above is exactly that bound in action (the stamp is the start of the minute).

### 3. What the chart shows; history and reload
- **Live only.** Opening a receipt interval starts an empty series and subscribes to the stream; the chart is in `loading` until the first admitted price, then `forming`. The history request is not sent (the SDK answers it locally with an empty, `earliestReached` page), scrolling left loads nothing, reconciliation never runs.
- **Before the first price** the chart stays empty with the notice "Секундные бары строятся из потока с момента открытия…" — no seed bar from the last minute close, no backfill.
- **Reload / interval switch / symbol switch** start empty again. Ticks are not persisted; the history cache holds official bars only, so receipt bars are never cached; the research snapshot may keep `interval: '1s'` and restores it as an empty live chart.
- **Host data:** `setHistory`/`pushLiveUpdate` with *bars* on a receipt interval are refused (deferred) — a host bar has no receipt time. Host price observations (`pushLiveUpdate(obs)`) are accepted with the time Tide handles them.

### 4. Memory
Each receipt series is bounded: `capacity` bars (default 3 600 → 1 h of `1s`, 5 h of `5s`, 15 h of `15s`). Trimming is amortised: when the array reaches 1.25 × capacity the oldest bars are dropped down to capacity, counted in `evicted`. Nothing else grows with time (the series keeps two numbers of state: last R and last S).

### 5. Meeting the rest of the chart
| Concern | Rule |
|---|---|
| Gaps | A bucket without a price stays absent (no carried-forward close). Silence is normal at ~1 price/s (ETH: half of all seconds), so only a silence longer than `maxGap` (15 s, the ADR-0013 default) is a `GapRecord` (`missing`). Gaps are never repaired (no history). |
| Transport break | Bars already formed stay (they are real receipts). The silence shows as a gap; nothing is reconciled. |
| Anchor (percent base) | An anchor fixed on a receipt interval resolves only on receipt intervals, and a source-time anchor never resolves on a receipt interval: the instants come from different clocks (`not-representable`, explained in the UI). |
| Compare | Compare series on a receipt interval are receipt series of the same host clock, so they are comparable to each other. |
| Signal markers | Projected by the occurrence's `current.receivedAt` on receipt intervals (the same clock as the bars), by `current.sourceTime` elsewhere (ADR-0013 §7). The engine itself is untouched. |
| Events | Corporate events stay placed by their own clock (ADR-0005); on a live-only window they usually fall outside the loaded range. |

### 6. Code placement
- `domain/market-data`: `src/core/receiptBars.ts` — `RECEIPT_INTERVALS`, `ReceiptSeriesStore` (a `SeriesStore` whose observation path is §2 and whose history path refuses bars), `receiptGaps`, `createSeriesStore`. Pure: R is passed in.
- `src/core/types.ts` / `timeframes.ts`: the three intervals, labels, steps, `barsPerSession`.
- `sdk`: `src/sdk/secondBars.ts` (empty live-only history page, notice text); `tide.ts` only routes through `createSeriesStore`, passes R to `applyObservation`, skips reconciliation and history for receipt intervals.
- Charting: second-level axis ticks (`TickWeight.Second/FiveSec/FifteenSec`, below `Minute`, existing weights unchanged) and `HH:MM:SS` labels.

## Alternatives
- **Source-time second buckets.** Impossible with minute stamps (all prices fall into `:00`). Rejected.
- **Interpolate times inside the minute** (spread arrivals evenly). Invents instants. Rejected (ADR-0011).
- **A separate "tape" widget** instead of intervals. Loses compare, crosshair, signal markers and the interval switcher, and duplicates the renderer. Rejected.
- **Server-side receipt ring** in the loopback adapter so a reload shows the last N minutes. Still receipt time (of the server), adds state to the adapter; deferred — the bounded store here is the same shape and can move later.
- **`1s` only.** At ~1 price/s most `1s` bars hold one price (O=H=L=C); `5s` and `15s` carry real OHLC. All three ship; `5s` is the recommended default for reading moves.

## Cost and consequences
- Receipt bars depend on the host: network jitter shifts prices between neighbouring seconds; a burst of delayed deliveries lands in one bucket. Two Tide instances can draw slightly different `1s` bars for the same minute.
- No history and no reload continuity: a receipt chart is a view of "since I opened it".
- A delayed price within the freshness bound is indistinguishable from a fresh one (provider limitation, §2).
- `Interval` grows by three members; every exhaustive table over intervals (labels, freshness policy, bars per session) has an entry for them.

## Failure criterion
The decision is wrong if a receipt bar is ever keyed by a source stamp; is created without an admitted observation (seed, backfill, carried-forward close); is merged with, reconciled against or cached as official history; holds a price stamped before one already accepted or older than `maxAge + resolution`; if a source-time anchor resolves on a receipt interval (or the reverse); if the store grows beyond 1.25 × capacity; or if a receipt bar time is shown without the "received" label. Each is a test in `tests/receiptBars.test.ts`.
