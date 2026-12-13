/**
 * Time scale on a logical bar-index axis (compressed: non-trading time takes no space).
 * Pure math, no DOM. Viewport persistence converts indices to bar TIMES (see viewport.ts) —
 * indices themselves are never persisted because history prepends shift them.
 *
 *   x(i) = width - (rightIndex - i + 0.5) * barSpacing
 */
export interface TimeScaleOptions {
  minBarSpacing: number;
  maxBarSpacing: number;
}

export class TimeScale {
  width = 0;
  barSpacing = 8;
  /** Logical (fractional) index of the bar centred at the right edge of the plot. */
  rightIndex = 0;
  readonly opts: TimeScaleOptions;

  constructor(opts: Partial<TimeScaleOptions> = {}) {
    this.opts = { minBarSpacing: 0.5, maxBarSpacing: 64, ...opts };
  }

  indexToX(i: number): number {
    return this.width - (this.rightIndex - i + 0.5) * this.barSpacing;
  }

  /** Fractional logical index under x. */
  xToIndexFloat(x: number): number {
    return this.rightIndex - (this.width - x) / this.barSpacing + 0.5;
  }

  /** Nearest bar index under x (may be outside data bounds). */
  xToIndex(x: number): number {
    return Math.round(this.xToIndexFloat(x) - 0.5);
  }

  visibleBarCount(): number {
    return this.width / this.barSpacing;
  }

  /** Inclusive index range of bars at least partially visible. */
  visibleRange(): { from: number; to: number } {
    return {
      from: Math.floor(this.xToIndexFloat(0) - 0.5),
      to: Math.ceil(this.xToIndexFloat(this.width) - 0.5),
    };
  }

  /** Zoom keeping the logical position under `x` fixed (no jumps). factor > 1 zooms in. */
  zoomAt(factor: number, x: number): void {
    const idx = this.xToIndexFloat(x);
    const s = clamp(this.barSpacing * factor, this.opts.minBarSpacing, this.opts.maxBarSpacing);
    this.barSpacing = s;
    this.rightIndex = idx - 0.5 + (this.width - x) / s;
  }

  pan(dxPx: number): void {
    this.rightIndex -= dxPx / this.barSpacing;
  }

  /** History was prepended: shift so the same bars stay under the same pixels. */
  shift(n: number): void {
    this.rightIndex += n;
  }

  /** Fit an inclusive index range into the width. */
  setVisibleIndices(from: number, to: number, rightPadBars = 0): void {
    const count = Math.max(1, to - from + 1 + rightPadBars);
    if (this.width > 0) {
      this.barSpacing = clamp(this.width / count, this.opts.minBarSpacing, this.opts.maxBarSpacing);
    }
    this.rightIndex = to + rightPadBars;
  }

  /** Change width keeping the visible index range (temporal meaning) fixed. */
  resize(width: number): void {
    if (this.width <= 0 || width <= 0) {
      this.width = width;
      return;
    }
    const left = this.xToIndexFloat(0);
    const right = this.xToIndexFloat(this.width);
    this.width = width;
    const span = right - left;
    this.barSpacing = clamp(width / span, this.opts.minBarSpacing, this.opts.maxBarSpacing);
    this.rightIndex = right - 0.5;
  }

  /** Keep at least `minVisible` bars of data on screen. */
  clampTo(barCount: number, minVisible = 3): void {
    if (barCount <= 0) return;
    const visible = this.visibleBarCount();
    const maxRight = barCount - 1 + Math.max(2, visible * 0.4);
    const minRight = Math.min(barCount - 1, minVisible - 1);
    if (this.rightIndex > maxRight) this.rightIndex = maxRight;
    if (this.rightIndex < minRight) this.rightIndex = minRight;
  }
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
