/**
 * Canvas 2D adapter of the Renderer Contract (src/view/renderer.ts) — the baseline renderer.
 * One stacked <canvas> per logical layer, so a hover repaints only `crosshair`, a live tick
 * repaints only the forming bar's column of `series` plus `indicators`/`scales`, and a layer that
 * is not invalidated keeps its pixels. Main thread only: input, focus and accessibility stay in
 * the DOM; no worker, OffscreenCanvas or WebGL (ADR-0014: not adopted without measured benefit).
 */
import { LAYERS, type ChartRenderer, type Invalidation, type LayerId, type LayerRenderStats, type RendererCapabilities, type RendererProbe, type RendererRegistration } from '../view/renderer';
import {
  drawCrosshair,
  drawIndicatorsLayer,
  drawScalesLayer,
  drawSeriesLayer,
  frameGeometry,
  tailDamage,
  type ChartFrame,
  type CrosshairFrame,
  type FrameGeometry,
} from './chartRenderer';

export interface Canvas2DFrame {
  chart: ChartFrame;
  crosshair: CrosshairFrame;
}

export class Canvas2DChartRenderer implements ChartRenderer<Canvas2DFrame> {
  readonly capabilities: RendererCapabilities = {
    id: 'canvas2d',
    offThread: false,
    gpu: false,
    surfaces: LAYERS.map((l) => [l]),
    partialTail: true,
  };
  private readonly contexts = new Map<LayerId, CanvasRenderingContext2D>();
  private width = 0;
  private height = 0;
  private dpr = 1;
  private geometry: FrameGeometry | null = null;
  private disposed = false;

  constructor(private readonly canvases: Readonly<Record<LayerId, HTMLCanvasElement>>) {}

  resize(width: number, height: number, dpr: number): void {
    if (this.disposed) return;
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    const pw = Math.max(1, Math.round(width * dpr));
    const ph = Math.max(1, Math.round(height * dpr));
    for (const id of LAYERS) {
      const c = this.canvases[id];
      if (c.width !== pw) c.width = pw;
      if (c.height !== ph) c.height = ph;
      c.style.width = `${width}px`;
      c.style.height = `${height}px`;
    }
    // resizing a canvas clears it: geometry from before is no longer on screen
    this.geometry = null;
  }

  render(frame: Canvas2DFrame, inv: Invalidation): LayerRenderStats {
    const stats: LayerRenderStats = { layers: [], ms: {}, partial: [] };
    if (this.disposed || this.width <= 0 || this.height <= 0) return stats;
    const f = frame.chart;
    const needsGeometry = inv.layers.has('series') || inv.layers.has('indicators') || inv.layers.has('scales');
    const tailOnly = inv.causes.size === 1 && inv.causes.has('tail') && this.geometry !== null;
    if (needsGeometry && !tailOnly) this.geometry = frameGeometry(f);
    const g = this.geometry;
    for (const id of LAYERS) {
      if (!inv.layers.has(id)) continue;
      const t0 = performance.now();
      const ctx = this.context(id);
      if (id === 'crosshair') {
        this.clear(ctx);
        drawCrosshair(ctx, frame.crosshair, this.geometry ?? undefined);
      } else if (g) {
        if (id === 'series' && tailOnly) {
          const damage = tailDamage(f, g);
          if (damage) drawSeriesLayer(ctx, f, g, damage);
          stats.partial.push(id);
        } else {
          this.clear(ctx);
          if (id === 'series') drawSeriesLayer(ctx, f, g);
          else if (id === 'indicators') drawIndicatorsLayer(ctx, f, g);
          else drawScalesLayer(ctx, f, g);
        }
      }
      stats.layers.push(id);
      stats.ms[id] = performance.now() - t0;
    }
    return stats;
  }

  /** Bytes held by the layer surfaces (diagnostics). */
  backingBytes(): number {
    let b = 0;
    for (const id of LAYERS) b += this.canvases[id].width * this.canvases[id].height * 4;
    return b;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.contexts.clear();
    this.geometry = null;
    // release backing stores right away instead of waiting for the elements to be collected
    for (const id of LAYERS) {
      this.canvases[id].width = 0;
      this.canvases[id].height = 0;
    }
  }

  private context(id: LayerId): CanvasRenderingContext2D {
    let ctx = this.contexts.get(id);
    if (!ctx) {
      ctx = this.canvases[id].getContext('2d')!;
      this.contexts.set(id, ctx);
    }
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    return ctx;
  }

  private clear(ctx: CanvasRenderingContext2D): void {
    ctx.clearRect(0, 0, this.width, this.height);
  }
}

/** Feature detection for the browser (platform adapter side of selectRenderer). */
export function probeBrowserRenderers(): RendererProbe {
  const hasDoc = typeof document !== 'undefined';
  let webgl2 = false;
  if (hasDoc) {
    try {
      webgl2 = typeof WebGL2RenderingContext !== 'undefined';
    } catch {
      webgl2 = false;
    }
  }
  return {
    canvas2d: hasDoc && typeof CanvasRenderingContext2D !== 'undefined',
    offscreenCanvas: typeof OffscreenCanvas !== 'undefined' && hasDoc && 'transferControlToOffscreen' in HTMLCanvasElement.prototype,
    worker: typeof Worker !== 'undefined',
    webgl2,
  };
}

/** The renderers this build ships. Only Canvas 2D exists, and it is the adopted baseline. */
export function canvas2dRegistration(canvases: Readonly<Record<LayerId, HTMLCanvasElement>>): RendererRegistration<Canvas2DFrame> {
  return { id: 'canvas2d', adopted: true, requires: (p) => p.canvas2d, create: () => new Canvas2DChartRenderer(canvases) };
}
