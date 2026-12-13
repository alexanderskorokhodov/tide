# The task

Build a lean, flexible charting library from scratch. No Chart.js, no TradingView Lightweight Charts, no uPlot. We want our own solution that drops into any web context today and ports cleanly to mobile (e.g. Flutter) later.

## What it needs

- **Real-time updates.** Load historical data, then apply live WebSocket events (~1 event per second per symbol) with no flicker, memory leaks, or layout jumps.
- **Core chart mechanics.** Clean scaling, pan and zoom, crosshair and hover inspection, timeframe switching, and predictable handling of reconnects and out-of-order or duplicate updates.
- **Portable design.** Keep chart state, data and time-scale math, and rendering in separate layers, so the core logic isn’t tangled up in DOM hacks or framework glue.

## Technical constraints

- **Lean and easy to reason about.** No heavy frontend framework, no one-off script.
- **No third-party charting libraries.** Write the charting logic and rendering yourself. Canvas is a good fit, but keep the architecture modular.
- **Framework-agnostic core.** TypeScript and vanilla JS are both welcome. Skip React, Vue, Angular, and bloated build chains. Small general-purpose utilities (cross-browser helpers, polyfills) are fine as long as the charting core stays self-contained.
- **Clear API.** Expose a self-contained interface for init, setting series and history, pushing live updates, resizing, and destroying cleanly. It should work anywhere, with no framework lock-in.
- **Think beyond the browser.** Keep data structures, coordinate mapping, and update rules explicit, so porting the logic to Flutter doesn’t mean untangling spaghetti.

## Features: research first, then build

We’re not handing you a checklist. Study existing tools like TradingView (and Lightweight Charts), Highcharts Stock, amCharts, ECharts, uPlot, and D3, and decide what actually matters to users.

- **Benchmark and pick.** Find what works, where users hit friction, and choose a focused set of high-value features. Build them reliably, not broadly.
- **Go beyond standard tools.** Build at least two genuinely useful capabilities that are missing or awkward in tools like TradingView. Solve real analytical or visual pain points, don’t add clutter.

## Why we grade it this way

We don’t want a list of half-baked widgets generated from a prompt. We want deliberate product choices: why you picked each feature, how the features fit together, and how well they run on your core engine.

We also look for agency. Make the calls yourself, and be ready to argue for every decision you made during implementation: architecture, trade-offs, what you built, and what you chose to leave out. “It seemed standard” isn’t an answer. “Here’s what I tried, what I rejected, and why” is.

## How we’ll judge the demo

- **Live feed, scales, and edge cases.** Does it handle history plus a live stream smoothly? Does it survive reconnects, duplicates, out-of-order updates, and missing intervals? Do scales and candles stay consistent across zoom, pan, resize, and timeframe switches?
- **API, integration, and cleanup.** Can we wire it into a test harness quickly without touching internals? Does it work across web contexts (TypeScript, vanilla JS, embedded views) with solid touch and mobile support? Does `destroy()` clean up every listener, loop, and timer?
- **Architecture and portability.** Are state, data and scale math, and rendering separated well enough that the core makes sense outside a browser, with no DOM hacks or bloated dependencies?
- **Product judgment, UX, and wow features.** Did you look past a generic checklist and make deliberate choices based on research? We reward a friction-free interface and original features that make analysis noticeably smarter, built on a clean, modular, rock-solid codebase.
- **Decision-making.** Can you explain and defend the choices you made, including the ones that didn’t work out?
- **Data hygiene.** Does the chart keep raw series out of globals and DOM nodes, render only what the current view needs, and stay honest about what can and can’t be protected client-side?
