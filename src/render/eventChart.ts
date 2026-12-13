/**
 * Event Compare chart: x = relative trading session (NOT calendar time), y = % change vs
 * each event's own session −1 close. Series are distinguished by dash pattern and marker
 * shape as well as colour. Also the compact sparkline used in the event card preview.
 */
import { createYAxis, tickDecimals, type EventPoint, type Formatters } from '../view/model';
import { drawMarker, roundRect, setupCanvas, type SeriesLine } from './chartRenderer';
import type { ThemeColors } from './theme';

export interface EventSeries {
  id: string;
  label: string;
  points: EventPoint[];
  color: string;
  dash: number[];
  marker: SeriesLine['marker'];
}

export interface EventChartGeom {
  left: number;
  right: number;
  top: number;
  bottom: number;
  pre: number;
  post: number;
  xOf(k: number): number;
  kAt(x: number): number;
}

export function eventGeom(width: number, height: number, pre: number, post: number): EventChartGeom {
  const left = 12;
  const right = width - 60;
  const top = 12;
  const bottom = height - 26;
  const span = Math.max(1, post - pre);
  const xOf = (k: number) => left + ((k - pre) / span) * (right - left);
  const kAt = (x: number) => Math.max(pre, Math.min(post, Math.round(pre + ((x - left) / (right - left)) * span)));
  return { left, right, top, bottom, pre, post, xOf, kAt };
}

export function drawEventChart(
  canvas: HTMLCanvasElement,
  w: number,
  h: number,
  dpr: number,
  T: ThemeColors,
  fmt: Formatters,
  series: EventSeries[],
  pre: number,
  post: number,
  hoverK: number | null,
  /** Localized hover label for session k (ADR-0016); English when absent. */
  sessionLabel: (k: string) => string = (k) => `session ${k}`,
): EventChartGeom {
  const ctx = setupCanvas(canvas, w, h, dpr);
  const g = eventGeom(w, h, pre, post);
  ctx.font = `11px ${T.font}`;
  ctx.textBaseline = 'middle';
  let min = 0;
  let max = 0;
  for (const s of series)
    for (const p of s.points) {
      if (p.pct === null) continue;
      min = Math.min(min, p.pct);
      max = Math.max(max, p.pct);
    }
  const ps = createYAxis();
  ps.top = g.top;
  ps.height = g.bottom - g.top;
  ps.setRange({ min, max }, 0.1);
  const ticks = ps.ticks(32);
  const dec = tickDecimals(ticks.length > 1 ? ticks[1] - ticks[0] : 1);
  // grid
  ctx.strokeStyle = T.grid;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (const v of ticks) {
    const y = Math.round(ps.toY(v)) + 0.5;
    ctx.moveTo(g.left, y);
    ctx.lineTo(g.right, y);
  }
  for (let k = pre; k <= post; k++) {
    const x = Math.round(g.xOf(k)) + 0.5;
    ctx.moveTo(x, g.top);
    ctx.lineTo(x, g.bottom);
  }
  ctx.stroke();
  // zero line and session 0
  ctx.strokeStyle = T.muted;
  ctx.setLineDash([2, 3]);
  ctx.beginPath();
  ctx.moveTo(g.left, Math.round(ps.toY(0)) + 0.5);
  ctx.lineTo(g.right, Math.round(ps.toY(0)) + 0.5);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.strokeStyle = T.event;
  ctx.beginPath();
  const x0 = Math.round(g.xOf(0)) + 0.5;
  ctx.moveTo(x0, g.top);
  ctx.lineTo(x0, g.bottom);
  ctx.stroke();
  // axes labels
  ctx.fillStyle = T.muted;
  for (const v of ticks) ctx.fillText(`${v > 0 ? '+' : ''}${v.toFixed(dec)}%`, g.right + 6, ps.toY(v));
  ctx.textAlign = 'center';
  const every = Math.ceil((post - pre + 1) / Math.max(2, Math.floor((g.right - g.left) / 34)));
  for (let k = pre; k <= post; k++) {
    if ((k - pre) % every !== 0 && k !== 0) continue;
    ctx.font = k === 0 ? `700 11px ${T.font}` : `11px ${T.font}`;
    ctx.fillText(k > 0 ? `+${k}` : `${k}`, g.xOf(k), g.bottom + 13);
  }
  ctx.textAlign = 'left';
  ctx.font = `11px ${T.font}`;
  // series
  for (const s of series) {
    ctx.strokeStyle = s.color;
    ctx.lineWidth = 2;
    ctx.setLineDash(s.dash);
    ctx.beginPath();
    let pen = false;
    for (const p of s.points) {
      if (p.pct === null) {
        pen = false; // missing session stays missing
        continue;
      }
      const x = g.xOf(p.k);
      const y = ps.toY(p.pct);
      if (!pen) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      pen = true;
    }
    ctx.stroke();
    ctx.setLineDash([]);
    for (const p of s.points) {
      if (p.pct === null) {
        if (!p.future) {
          // explicit missing-data mark on the axis
          ctx.fillStyle = T.gap;
          ctx.fillText('×', g.xOf(p.k) - 3, g.bottom - 6);
        }
        continue;
      }
      drawMarker(ctx, s.marker, g.xOf(p.k), ps.toY(p.pct), p.k === 0 ? 4 : 2.6, s.color, T.surface);
    }
  }
  // hover
  if (hoverK !== null) {
    const x = Math.round(g.xOf(hoverK)) + 0.5;
    ctx.strokeStyle = T.crosshair;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(x, g.top);
    ctx.lineTo(x, g.bottom);
    ctx.stroke();
    ctx.setLineDash([]);
    const label = sessionLabel(`${hoverK > 0 ? '+' : ''}${hoverK}`);
    const tw = ctx.measureText(label).width + 10;
    ctx.fillStyle = T.text;
    roundRect(ctx, Math.min(Math.max(g.left, x - tw / 2), g.right - tw), g.bottom + 2, tw, 20, 3);
    ctx.fill();
    ctx.fillStyle = T.surface;
    ctx.fillText(label, Math.min(Math.max(g.left, x - tw / 2), g.right - tw) + 5, g.bottom + 12);
  }
  void fmt;
  return g;
}

/** Compact reaction preview for the event card. */
export function drawSparkline(
  canvas: HTMLCanvasElement,
  w: number,
  h: number,
  dpr: number,
  T: ThemeColors,
  points: EventPoint[],
): void {
  const ctx = setupCanvas(canvas, w, h, dpr);
  const vals = points.filter((p) => p.pct !== null).map((p) => p.pct as number);
  if (!vals.length) return;
  const min = Math.min(0, ...vals);
  const max = Math.max(0, ...vals);
  const pad = (max - min) * 0.15 || 1;
  const toY = (v: number) => 4 + (1 - (v - (min - pad)) / (max - min + 2 * pad)) * (h - 8);
  const k0 = points[0].k;
  const k1 = points[points.length - 1].k;
  const toX = (k: number) => 6 + ((k - k0) / Math.max(1, k1 - k0)) * (w - 12);
  ctx.strokeStyle = T.muted;
  ctx.setLineDash([2, 3]);
  ctx.beginPath();
  ctx.moveTo(0, toY(0));
  ctx.lineTo(w, toY(0));
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.strokeStyle = T.event;
  ctx.beginPath();
  ctx.moveTo(toX(0), 0);
  ctx.lineTo(toX(0), h);
  ctx.stroke();
  ctx.strokeStyle = T.accent;
  ctx.lineWidth = 2;
  ctx.beginPath();
  let pen = false;
  for (const p of points) {
    if (p.pct === null) {
      pen = false;
      continue;
    }
    if (!pen) ctx.moveTo(toX(p.k), toY(p.pct));
    else ctx.lineTo(toX(p.k), toY(p.pct));
    pen = true;
  }
  ctx.stroke();
}
