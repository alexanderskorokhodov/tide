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
