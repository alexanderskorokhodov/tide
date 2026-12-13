/**
 * presentation/render-model: the Renderer Contract.
 *
 * Pure and platform-neutral (no DOM, Canvas, timers or clock). It fixes three things every
 * renderer — Canvas 2D today; a Worker/OffscreenCanvas, WebGL2 or Flutter CustomPainter
 * adapter later — has to agree on:
 *   1. the logical layers of a chart and which invalidation causes dirty which layer;
 *   2. the adapter interface the SDK drives (resize / render(frame, invalidation) / dispose);
 *   3. how a renderer is chosen: an advanced renderer is used only when it is explicitly
 *      requested or marked `adopted` on measured evidence (ADR-0014, playground/bench.html).
 *
 * The domain computes meaning; the render frame carries geometry and labels; renderers only draw.
 * A renderer never owns market or research state (no second mutable owner of domain data).
 */

/** Logical layers, bottom → top. Each one can be repainted without the others. */
export type LayerId = 'series' | 'indicators' | 'scales' | 'crosshair';
export const LAYERS: readonly LayerId[] = ['series', 'indicators', 'scales', 'crosshair'];

/**
 * Why a frame is needed. A cause dirties only the layers that depend on it:
 *   surface     size, device pixel ratio, theme, layout                 → all layers
 *   viewport    pan / zoom / price range / tick geometry changed        → all layers
 *   data        bars merged, new bar, prepend, mode or anchor change    → all layers
 *   tail        the newest bar changed in place (live tick)             → series, indicators, scales
 *   style       chart type (candles / line)                             → series
 *   annotations gaps, anchor marker, events, compare overlays, hints    → indicators
 *   pointer     crosshair / hover / pinned inspection                   → crosshair
 */
export type InvalidationCause = 'surface' | 'viewport' | 'data' | 'tail' | 'style' | 'annotations' | 'pointer';

export const CAUSE_LAYERS: Readonly<Record<InvalidationCause, readonly LayerId[]>> = {
  surface: LAYERS,
  viewport: LAYERS,
  data: LAYERS,
  tail: ['series', 'indicators', 'scales'],
  style: ['series'],
  annotations: ['indicators'],
  pointer: ['crosshair'],
};

export interface Invalidation {
  readonly layers: ReadonlySet<LayerId>;
  readonly causes: ReadonlySet<InvalidationCause>;
}

/**
 * Accumulates invalidations between frames. The SDK schedules a frame only while something is
 * pending, so a chart at rest draws nothing (no idle loop).
 */
export class LayerInvalidator {
  private layers = new Set<LayerId>();
  private causes = new Set<InvalidationCause>();

  mark(cause: InvalidationCause): void {
    this.causes.add(cause);
    for (const l of CAUSE_LAYERS[cause]) this.layers.add(l);
  }

  get pending(): boolean {
    return this.layers.size > 0;
  }

  has(layer: LayerId): boolean {
    return this.layers.has(layer);
  }

  /** Return the accumulated invalidation and reset. */
  take(): Invalidation {
    const r: Invalidation = { layers: this.layers, causes: this.causes };
    this.layers = new Set();
    this.causes = new Set();
    return r;
  }
}

/**
 * Shared frame geometry (scales, ticks, layout) that every layer depends on. When it changes
 * between two frames, a 'tail' or 'pointer' frame is escalated to 'viewport' by the SDK, so no
 * layer is ever drawn against stale geometry.
 */
export interface GeometryInput {
  width: number;
  height: number;
  dpr: number;
  plotW: number;
  priceTop: number;
  priceH: number;
  volH: number;
  eventH: number;
  priceMin: number;
  priceMax: number;
  barSpacing: number;
  /** x of bar index 0 — together with barSpacing fixes the index → x mapping. */
  x0: number;
  barCount: number;
  firstT: number | null;
  mode: string;
  chartType: string;
}

export function geometryKey(g: GeometryInput): string {
  return [g.width, g.height, g.dpr, g.plotW, g.priceTop, g.priceH, g.volH, g.eventH, g.priceMin, g.priceMax, g.barSpacing, g.x0, g.barCount, g.firstT, g.mode, g.chartType].join('|');
}

/** Per-layer timing a renderer reports for one frame (ms, measured by the adapter). */
export interface LayerRenderStats {
  layers: LayerId[];
  ms: Partial<Record<LayerId, number>>;
  /** Layers repainted only in a damaged region (e.g. the forming bar), not in full. */
  partial: LayerId[];
}

export interface RendererCapabilities {
  /** 'canvas2d' | 'offscreen-worker' | 'webgl2' | a platform adapter id. */
  id: string;
  /** Draws off the main thread: frames must then be structured-cloneable (no closures/methods). */
  offThread: boolean;
  gpu: boolean;
  /** Physical surfaces and the logical layers each one holds (one surface per layer = fully independent). */
  surfaces: readonly (readonly LayerId[])[];
  /** Can repaint only the damaged region for 'tail' frames. */
  partialTail: boolean;
}

/**
 * The adapter interface. `Frame` is the renderer's input model; the Canvas 2D adapter takes the
 * main-thread frame (render/chartRenderer.ts). An off-thread adapter declares `offThread` and
 * takes a cloneable frame (numbers, typed arrays, pre-formatted labels) instead.
 */
export interface ChartRenderer<Frame> {
  readonly capabilities: RendererCapabilities;
  /** CSS pixels + device pixel ratio. Must not draw. */
  resize(width: number, height: number, dpr: number): void;
  /** Draw exactly the invalidated layers of `frame`; other layers keep their pixels. */
  render(frame: Frame, invalidation: Invalidation): LayerRenderStats;
  /** Idempotent: releases surfaces, contexts, workers. */
  dispose(): void;
}

/** What the host platform offers (feature detection is done by the platform adapter). */
export interface RendererProbe {
  canvas2d: boolean;
  offscreenCanvas: boolean;
  worker: boolean;
  webgl2: boolean;
}

export interface RendererRegistration<Frame> {
  id: string;
  requires(probe: RendererProbe): boolean;
  /**
   * True only when the bench shows a benefit worth the added complexity on target devices
   * (ADR-0014). 'auto' never picks an unadopted renderer.
   */
  adopted: boolean;
  create(): ChartRenderer<Frame>;
}

/** Pick a renderer: an explicit, available request wins; 'auto' takes the first adopted, available one. */
export function selectRenderer<Frame>(
  registrations: readonly RendererRegistration<Frame>[],
  probe: RendererProbe,
  preference: string = 'auto',
): RendererRegistration<Frame> | null {
  if (preference !== 'auto') {
    const r = registrations.find((x) => x.id === preference && x.requires(probe));
    if (r) return r;
  }
  return registrations.find((x) => x.adopted && x.requires(probe)) ?? null;
}

/** Small fixed-size ring of durations with percentiles, for diagnostics. */
export class DurationRing {
  private buf: number[] = [];
  private i = 0;
  count = 0;
  constructor(private readonly size = 120) {}

  push(ms: number): void {
    if (this.buf.length < this.size) this.buf.push(ms);
    else this.buf[this.i] = ms;
    this.i = (this.i + 1) % this.size;
    this.count++;
  }

  summary(): { count: number; p50: number | null; p95: number | null; max: number | null } {
    if (!this.buf.length) return { count: this.count, p50: null, p95: null, max: null };
    const s = [...this.buf].sort((a, b) => a - b);
    const q = (p: number) => round3(s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))]);
    return { count: this.count, p50: q(0.5), p95: q(0.95), max: round3(s[s.length - 1]) };
  }
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;
