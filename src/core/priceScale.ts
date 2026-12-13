/** Price scale: autoscale over the visible range, mapping and "nice" tick generation. Pure. */

export interface PriceRange {
  min: number;
  max: number;
}

export class PriceScale {
  height = 0;
  top = 0;
  min = 0;
  max = 1;

  setRange(r: PriceRange, padding = 0.08): void {
    let { min, max } = r;
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      min = 0;
      max = 1;
    }
    if (max - min < 1e-9) {
      const d = Math.abs(max) * 0.01 || 1;
      min -= d;
      max += d;
    }
    const pad = (max - min) * padding;
    this.min = min - pad;
    this.max = max + pad;
  }

  toY(v: number): number {
    return this.top + (1 - (v - this.min) / (this.max - this.min)) * this.height;
  }

  fromY(y: number): number {
    return this.min + (1 - (y - this.top) / this.height) * (this.max - this.min);
  }

  ticks(minSpacingPx = 36): number[] {
    const count = Math.max(2, Math.floor(this.height / minSpacingPx));
    const step = niceStep((this.max - this.min) / count);
    const out: number[] = [];
    const start = Math.ceil(this.min / step) * step;
    for (let v = start; v <= this.max + step * 1e-6; v += step) out.push(round(v, step));
    return out;
  }
}

/**
 * Manual price scale (the person dragged the price axis): a fixed visible price range that no
 * longer follows autoscale. `null` = automatic. Expressed in the units of the current scale
 * (price or percent), so it is meaningful only for the series/mode it was set on.
 */
export type ManualPriceRange = PriceRange | null;

/** Smallest span a manual range may shrink to, relative to the pivot value (avoids a zero-height scale). */
const MIN_REL_SPAN = 1e-6;

/**
 * Stretch (factor > 1) or compress (factor < 1) the visible price range around `pivot`:
 * the pivot keeps its screen position, the span becomes span / factor.
 */
export function zoomPriceRange(r: PriceRange, factor: number, pivot: number): PriceRange {
  if (!(factor > 0) || !Number.isFinite(factor)) return { ...r };
  const p = Number.isFinite(pivot) ? Math.min(r.max, Math.max(r.min, pivot)) : (r.min + r.max) / 2;
  const minSpan = Math.max(Math.abs(p) * MIN_REL_SPAN, 1e-9);
  const span = Math.max(minSpan, (r.max - r.min) / factor);
  const t = r.max > r.min ? (p - r.min) / (r.max - r.min) : 0.5;
  return { min: p - t * span, max: p - t * span + span };
}

/** Shift the visible price range by `delta` (in price units; positive = show higher prices). */
export function panPriceRange(r: PriceRange, delta: number): PriceRange {
  if (!Number.isFinite(delta)) return { ...r };
  return { min: r.min + delta, max: r.max + delta };
}

export function niceStep(raw: number): number {
  if (!(raw > 0)) return 1;
  const exp = Math.floor(Math.log10(raw));
  const base = Math.pow(10, exp);
  const f = raw / base;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return nice * base;
}

function round(v: number, step: number): number {
  const decimals = Math.max(0, -Math.floor(Math.log10(step)) + 2);
  return Number(v.toFixed(Math.min(10, decimals)));
}

export function decimalsFor(step: number): number {
  if (step >= 1) return step % 1 === 0 ? 0 : 2;
  return Math.min(8, Math.max(2, -Math.floor(Math.log10(step)) + 1));
}
