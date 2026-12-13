# ADR-0010 · Rendering as an adapter: RenderModel (pure) → Canvas (dumb)

- Status: **Proposed** · 2026-12-13
- Requirement: spec §6 (no idle redraws, Retina, separation), §14 (distinguishability not by color alone); contract §4 (renderer receives primitives), §15.3 ("Canvas can draw render primitives/labels, not compute financial meanings")

## Decision
1. `presentation/render-model` — pure functions: `(ChartView, scales, SeriesReadModel | ReturnSeries[], themeTokens, textMetrics) → PlotPrimitive[]` by layer (grid/axes, series, markers, overlay-crosshair). No DOM; portable (Flutter `CustomPainter` draws the same primitives).
2. `adapters/browser/canvas` only draws primitives, taking `devicePixelRatio` into account; text measurement goes through the `TextMetricsPort` port (Canvas `measureText` in the browser).
3. Per-layer invalidation: data/axes vs hover overlay; rendering only on `requestFrame` when the dirty flag is set; at rest — 0 frames (diagnostics counts draws).
4. Theme: CSS custom properties → normalized tokens once per theme change, not per frame.
5. Compared series are distinguished by stroke style + marker shape + label, not by color alone.

## Alternatives
- Drawing directly from domain objects onto Canvas — faster to write, but moves financial meaning into the renderer and breaks portability.
- Retained scene graph/WebGL — not needed for v0.1 volumes.

## Failure criterion
Return/base computation found in `adapters/browser` or `presentation/ui` (R-14); or > 0 frames over 5 s at rest (diagnostics).
