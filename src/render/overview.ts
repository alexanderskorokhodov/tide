/**
 * Overview & Detail navigator: the whole loaded history as a thin line with the current
 * detail window outlined. Drawn only when data or viewport changes.
 */
import type { Bar } from '../core/shared';
import { setupCanvas } from './chartRenderer';
import type { ThemeColors } from './theme';

export interface OverviewGeom {
  /** Pixel x for a bar index. */
  xOf(i: number): number;
  /** Bar index for pixel x. */
  iAt(x: number): number;
  winX0: number;
  winX1: number;
}

export function drawOverview(
  canvas: HTMLCanvasElement,
  w: number,
  h: number,
  dpr: number,
  T: ThemeColors,
  bars: readonly Bar[],
  visFrom: number,
  visTo: number,
  anchorIndex: number | null,
  earliestReached: boolean,
): OverviewGeom {
  const ctx = setupCanvas(canvas, w, h, dpr);
  const n = bars.length;
  const pad = 2;
  const xOf = (i: number) => pad + (n <= 1 ? 0 : (i / (n - 1)) * (w - 2 * pad));
  const iAt = (x: number) => (n <= 1 ? 0 : ((x - pad) / (w - 2 * pad)) * (n - 1));
  if (n === 0) return { xOf, iAt, winX0: 0, winX1: 0 };
  let min = Infinity;
  let max = -Infinity;
  // decimate: one sample per pixel column
  const stepI = Math.max(1, Math.floor(n / w));
  for (let i = 0; i < n; i += 1) {
    const c = bars[i].c;
    if (c < min) min = c;
    if (c > max) max = c;
  }
  const toY = (v: number) => 3 + (1 - (v - min) / (max - min || 1)) * (h - 6);
  ctx.strokeStyle = T.muted;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 0; i < n; i += stepI) {
    const x = xOf(i);
    const y = toY(bars[i].c);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.lineTo(xOf(n - 1), toY(bars[n - 1].c));
  ctx.stroke();
  const x0 = Math.max(0, xOf(Math.max(0, visFrom)));
  const x1 = Math.min(w, xOf(Math.min(n - 1, visTo)));
  ctx.fillStyle = T.accent;
  ctx.globalAlpha = 0.12;
  ctx.fillRect(x0, 0, Math.max(4, x1 - x0), h);
  ctx.globalAlpha = 1;
  ctx.strokeStyle = T.accent;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(Math.round(x0) + 0.5, 0.75, Math.max(4, Math.round(x1 - x0)), h - 1.5);
  if (anchorIndex !== null && anchorIndex >= 0 && anchorIndex < n) {
    ctx.strokeStyle = T.anchor;
    ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.moveTo(Math.round(xOf(anchorIndex)) + 0.5, 0);
    ctx.lineTo(Math.round(xOf(anchorIndex)) + 0.5, h);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  if (!earliestReached) {
    ctx.fillStyle = T.muted;
    ctx.fillText('‹', 1, h / 2 + 3);
  }
  return { xOf, iAt, winX0: x0, winX1: x1 };
}
