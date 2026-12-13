/**
 * Canvas 2D renderer for the main chart. Receives a prepared frame description and draws
 * only the visible slice. Two layers: `base` (data, axes) and `overlay` (crosshair) so a
 * hover never repaints candles. No animation loop: drawing happens only when invalidated.
 */
import type { Bar, ChartType, Interval } from '../core/types';
import type { TimeScale } from '../core/timeScale';
import { PriceScale, decimalsFor, niceStep } from '../core/priceScale';
import { selectTimeTicks } from '../core/timeTicks';
import type { ThemeColors } from './theme';
import type { Formatters } from './format';

export const PRICE_AXIS_W = 64;
export const TIME_AXIS_H = 24;
export const EVENT_STRIP_H = 18;

export interface Layout {
  width: number;
  height: number;
  plotW: number;
  /** price pane */
  priceTop: number;
  priceH: number;
  /** volume pane (0 height when hidden) */
  volTop: number;
  volH: number;
  /** event marker strip */
  eventTop: number;
  eventH: number;
  timeTop: number;
}

export function computeLayout(width: number, height: number, volume: boolean, events: boolean): Layout {
  const plotW = Math.max(10, width - PRICE_AXIS_W);
  const timeTop = height - TIME_AXIS_H;
  const eventH = events ? EVENT_STRIP_H : 0;
  const eventTop = timeTop - eventH;
  const avail = eventTop - 8;
  const volH = volume ? Math.round(Math.min(90, Math.max(28, avail * 0.18))) : 0;
  const volTop = eventTop - volH;
  return { width, height, plotW, priceTop: 8, priceH: Math.max(10, volTop - 8 - (volume ? 6 : 0)), volTop, volH, eventTop, eventH, timeTop };
}

export interface SeriesLine {
  label: string;
  /** Value per primary bar index (percent in percent mode), NaN = missing. */
  valueAt: (i: number) => number;
  color: string;
  dash: number[];
  marker: 'circle' | 'square' | 'triangle' | 'diamond';
}

export interface GapMark {
  /** Gap lies between bar index `after` and `after + 1`. */
  after: number;
  count: number;
  repaired?: boolean;
}

export interface EventMark {
  index: number;
  id: string;
  selected: boolean;
  excluded: boolean;
}

export interface ChartFrame {
  layout: Layout;
  dpr: number;
  theme: ThemeColors;
  fmt: Formatters;
  interval: Interval;
  chartType: ChartType;
  bars: readonly Bar[];
  ts: TimeScale;
  ps: PriceScale;
  /** 'price' = absolute prices; 'percent' = return from anchor. */
  mode: 'price' | 'percent';
  /** Percent mode: primary + compare lines. */
  lines: SeriesLine[];
  volume: boolean;
  gaps: GapMark[];
  events: EventMark[];
  anchorIndex: number | null;
  anchorLabel: string | null;
  showLastPrice: boolean;
  loadingLeft: boolean;
  historyStart: boolean;
  priceDecimals: number;
  watermark: string | null;
}

export interface CrosshairFrame {
  layout: Layout;
  dpr: number;
  theme: ThemeColors;
  fmt: Formatters;
  interval: Interval;
  ts: TimeScale;
  ps: PriceScale;
  mode: 'price' | 'percent';
  index: number | null;
  y: number | null;
  barT: number | null;
  pinned: boolean;
  priceDecimals: number;
  pickingAnchor: boolean;
}

export function setupCanvas(canvas: HTMLCanvasElement, w: number, h: number, dpr: number): CanvasRenderingContext2D {
  const pw = Math.max(1, Math.round(w * dpr));
  const ph = Math.max(1, Math.round(h * dpr));
  if (canvas.width !== pw) canvas.width = pw;
  if (canvas.height !== ph) canvas.height = ph;
  canvas.style.width = `${w}px`;
  canvas.style.height = `${h}px`;
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return ctx;
}

/** Crisp 1px line coordinate. */
const px = (v: number) => Math.round(v) + 0.5;

export function autoscale(frame: Pick<ChartFrame, 'bars' | 'ts' | 'mode' | 'lines' | 'chartType'>): { min: number; max: number } {
  const { from, to } = frame.ts.visibleRange();
  const lo = Math.max(0, from);
  const hi = Math.min(frame.bars.length - 1, to);
  let min = Infinity;
  let max = -Infinity;
  if (frame.mode === 'percent') {
    for (const line of frame.lines) {
      for (let i = lo; i <= hi; i++) {
        const v = line.valueAt(i);
        if (Number.isFinite(v)) {
          if (v < min) min = v;
          if (v > max) max = v;
        }
      }
    }
    // keep the 0% base line in view
    min = Math.min(min, 0);
    max = Math.max(max, 0);
  } else {
    for (let i = lo; i <= hi; i++) {
      const b = frame.bars[i];
      const l = frame.chartType === 'line' ? b.c : b.l;
      const h = frame.chartType === 'line' ? b.c : b.h;
      if (l < min) min = l;
      if (h > max) max = h;
    }
  }
  return { min, max };
}

export function drawChart(ctx: CanvasRenderingContext2D, f: ChartFrame): void {
  const { layout: L, theme: T, ts, ps, bars } = f;
  ctx.font = `11px ${T.font}`;
  ctx.textBaseline = 'middle';
  const { from, to } = ts.visibleRange();
  const lo = Math.max(0, from);
  const hi = Math.min(bars.length - 1, to);

  // ---- grid + price axis
  const ticks = ps.ticks(Math.max(28, L.priceH / 8));
  const step = ticks.length > 1 ? ticks[1] - ticks[0] : niceStep(ps.max - ps.min);
  const dec = f.mode === 'percent' ? decimalsFor(step) : Math.max(f.priceDecimals, decimalsFor(step));
  ctx.strokeStyle = T.grid;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (const v of ticks) {
    const y = px(ps.toY(v));
    if (y < L.priceTop || y > L.priceTop + L.priceH) continue;
    ctx.moveTo(0, y);
    ctx.lineTo(L.plotW, y);
  }
  ctx.stroke();

  // ---- time ticks & vertical grid
  const tticks = selectTimeTicks(bars, lo, hi, f.interval, f.fmt.tz, (i) => ts.indexToX(i), 84);
  ctx.beginPath();
  for (const tk of tticks) {
    const x = px(ts.indexToX(tk.index));
    ctx.moveTo(x, L.priceTop);
    ctx.lineTo(x, L.timeTop);
  }
  ctx.stroke();

  // ---- zero line in percent mode
  if (f.mode === 'percent') {
    const y0 = px(ps.toY(0));
    ctx.strokeStyle = T.muted;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(0, y0);
    ctx.lineTo(L.plotW, y0);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, L.plotW, L.timeTop);
  ctx.clip();

  // ---- watermark
  if (f.watermark) {
    ctx.fillStyle = T.grid;
    ctx.font = `600 ${Math.max(14, Math.min(28, L.plotW / 18))}px ${T.font}`;
    ctx.textAlign = 'center';
    ctx.fillText(f.watermark, L.plotW / 2, L.priceTop + L.priceH / 2);
    ctx.textAlign = 'left';
    ctx.font = `11px ${T.font}`;
  }

  // ---- gaps (explicit, hatched, never interpolated)
  for (const g of f.gaps) {
    if (g.after < lo - 1 || g.after > hi) continue;
    const x = (ts.indexToX(g.after) + ts.indexToX(g.after + 1)) / 2;
    const w = Math.max(3, ts.barSpacing * 0.7);
    hatch(ctx, x - w / 2, L.priceTop, w, L.eventTop - L.priceTop, g.repaired ? T.muted : T.gap);
  }

  // ---- anchor marker
  if (f.anchorIndex !== null) {
    const x = px(ts.indexToX(f.anchorIndex));
    ctx.strokeStyle = T.anchor;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(x, L.priceTop);
    ctx.lineTo(x, L.eventTop);
    ctx.stroke();
    ctx.setLineDash([]);
    if (f.anchorLabel) {
      ctx.font = `600 10px ${T.font}`;
      const w = ctx.measureText(f.anchorLabel).width + 10;
      const lx = Math.min(Math.max(0, x - w / 2), L.plotW - w);
      ctx.fillStyle = T.anchor;
      roundRect(ctx, lx, L.priceTop, w, 16, 3);
      ctx.fill();
      ctx.fillStyle = T.surface;
      ctx.fillText(f.anchorLabel, lx + 5, L.priceTop + 8);
      ctx.font = `11px ${T.font}`;
    }
  }

  // ---- series
  if (f.mode === 'percent') {
    for (const line of f.lines) drawLine(ctx, f, line.valueAt, line.color, line.dash, 1.75, lo, hi);
    // end-of-line labels + markers (non-colour distinction)
    for (const line of f.lines) {
      let li = hi;
      while (li >= lo && !Number.isFinite(line.valueAt(li))) li--;
      if (li < lo) continue;
      const x = ts.indexToX(li);
      const y = ps.toY(line.valueAt(li));
      drawMarker(ctx, line.marker, x, y, 3.5, line.color, T.surface);
    }
  } else if (f.chartType === 'line') {
    drawLine(ctx, f, (i) => bars[i].c, T.accent, [], 1.75, lo, hi);
  } else {
    drawCandles(ctx, f, lo, hi);
  }

  // ---- volume
  if (f.volume && L.volH > 0) {
    let vmax = 0;
    for (let i = lo; i <= hi; i++) {
      const v = bars[i].v;
      if (v !== null && v > vmax) vmax = v;
    }
    const bw = Math.max(1, ts.barSpacing * 0.7);
    if (vmax > 0) {
      for (let i = lo; i <= hi; i++) {
        const b = bars[i];
        const x = ts.indexToX(i);
        if (b.v === null) {
          // unknown volume: tiny dotted stub, not a zero bar
          ctx.fillStyle = T.muted;
          ctx.fillRect(x - 0.5, L.volTop + L.volH - 2, 1, 2);
          continue;
        }
        const hgt = (b.v / vmax) * (L.volH - 2);
        ctx.fillStyle = b.c >= b.o ? T.up : T.down;
        ctx.globalAlpha = b.provisional ? 0.25 : 0.45;
        ctx.fillRect(x - bw / 2, L.volTop + L.volH - hgt, bw, hgt);
        ctx.globalAlpha = 1;
      }
    } else {
      ctx.fillStyle = T.muted;
      ctx.fillText('Объём недоступен для этого ряда', 6, L.volTop + L.volH / 2);
    }
    ctx.strokeStyle = T.grid;
    ctx.beginPath();
    ctx.moveTo(0, px(L.volTop - 3));
    ctx.lineTo(L.plotW, px(L.volTop - 3));
    ctx.stroke();
  }

  // ---- event markers (compact; no text on chart)
  if (L.eventH > 0) {
    for (const e of f.events) {
      if (e.index < lo || e.index > hi) continue;
      const x = ts.indexToX(e.index);
      const y = L.eventTop + L.eventH / 2;
      const r = e.selected ? 6 : 5;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = e.excluded ? T.surface : T.event;
      ctx.fill();
      ctx.lineWidth = e.selected ? 2 : 1;
      ctx.strokeStyle = e.selected ? T.focus : T.event;
      ctx.stroke();
      ctx.fillStyle = e.excluded ? T.event : T.surface;
      ctx.font = `700 8px ${T.font}`;
      ctx.textAlign = 'center';
      ctx.fillText(e.excluded ? '?' : 'E', x, y + 0.5);
      ctx.textAlign = 'left';
      ctx.font = `11px ${T.font}`;
    }
  }

  // ---- lazy history loading indicator / start of history
  if (f.loadingLeft || f.historyStart) {
    const x0 = ts.indexToX(0) - ts.barSpacing;
    if (x0 > 0) {
      ctx.fillStyle = T.muted;
      ctx.textAlign = 'right';
      ctx.fillText(f.loadingLeft ? 'Загрузка истории…' : 'Начало доступной истории', Math.max(110, x0 - 4), L.priceTop + 14);
      ctx.textAlign = 'left';
    }
  }
  ctx.restore();

  // ---- axes
  ctx.fillStyle = T.surface;
  ctx.fillRect(L.plotW, 0, L.width - L.plotW, L.height);
  ctx.fillRect(0, L.timeTop, L.plotW, L.height - L.timeTop);
  ctx.strokeStyle = T.border;
  ctx.beginPath();
  ctx.moveTo(px(L.plotW), 0);
  ctx.lineTo(px(L.plotW), L.timeTop);
  ctx.moveTo(0, px(L.timeTop));
  ctx.lineTo(L.plotW, px(L.timeTop));
  ctx.stroke();
  ctx.fillStyle = T.muted;
  for (const v of ticks) {
    const y = ps.toY(v);
    if (y < L.priceTop + 6 || y > L.priceTop + L.priceH - 4) continue;
    const label = f.mode === 'percent' ? f.fmt.pct(v) : f.fmt.price(v, dec);
    ctx.fillText(label, L.plotW + 6, y);
  }
  for (const tk of tticks) {
    const x = ts.indexToX(tk.index);
    const label = f.fmt.axis(tk.t, f.interval, tk.weight);
    ctx.font = tk.weight >= 6 ? `600 11px ${T.font}` : `11px ${T.font}`;
    const w = ctx.measureText(label).width;
    if (x - w / 2 < 0 || x + w / 2 > L.plotW) continue;
    ctx.fillText(label, x - w / 2, L.timeTop + TIME_AXIS_H / 2);
  }
  ctx.font = `11px ${T.font}`;

  // ---- last value label
  if (f.showLastPrice && bars.length) {
    const lastI = bars.length - 1;
    const last = bars[lastI];
    let v: number;
    let color: string;
    if (f.mode === 'percent') {
      v = f.lines[0]?.valueAt(lastI) ?? NaN;
      color = f.lines[0]?.color ?? T.accent;
    } else {
      v = last.c;
      color = last.c >= last.o ? T.up : T.down;
    }
    if (Number.isFinite(v)) {
      const y = ps.toY(v);
      if (y >= L.priceTop && y <= L.priceTop + L.priceH) {
        ctx.strokeStyle = color;
        ctx.setLineDash([1, 2]);
        ctx.beginPath();
        ctx.moveTo(0, px(y));
        ctx.lineTo(L.plotW, px(y));
        ctx.stroke();
        ctx.setLineDash([]);
        axisLabel(ctx, L, y, f.mode === 'percent' ? f.fmt.pct(v) : f.fmt.price(v, f.priceDecimals), color, T.surface);
      }
    }
  }
}

export function drawCrosshair(ctx: CanvasRenderingContext2D, c: CrosshairFrame): void {
  const { layout: L, theme: T } = c;
  if (c.index === null) return;
  const x = c.ts.indexToX(c.index);
  if (x < 0 || x > L.plotW) return;
  ctx.font = `11px ${T.font}`;
  ctx.textBaseline = 'middle';
  ctx.strokeStyle = c.pickingAnchor ? T.anchor : T.crosshair;
  ctx.lineWidth = 1;
  ctx.setLineDash(c.pinned ? [] : [3, 3]);
  ctx.beginPath();
  ctx.moveTo(px(x), L.priceTop);
  ctx.lineTo(px(x), L.timeTop);
  if (c.y !== null && c.y >= L.priceTop && c.y <= L.priceTop + L.priceH) {
    ctx.moveTo(0, px(c.y));
    ctx.lineTo(L.plotW, px(c.y));
  }
  ctx.stroke();
  ctx.setLineDash([]);
  if (c.y !== null && c.y >= L.priceTop && c.y <= L.priceTop + L.priceH) {
    const v = c.ps.fromY(c.y);
    axisLabel(ctx, L, c.y, c.mode === 'percent' ? c.fmt.pct(v) : c.fmt.price(v, c.priceDecimals), T.text, T.surface);
  }
  if (c.barT !== null) {
    const label = c.fmt.barTime(c.barT, c.interval);
    const w = ctx.measureText(label).width + 10;
    const lx = Math.min(Math.max(0, x - w / 2), L.plotW - w);
    ctx.fillStyle = T.text;
    roundRect(ctx, lx, L.timeTop + 2, w, TIME_AXIS_H - 4, 3);
    ctx.fill();
    ctx.fillStyle = T.surface;
    ctx.fillText(label, lx + 5, L.timeTop + TIME_AXIS_H / 2);
  }
}

// ------------------------------------------------------------------ helpers
function drawCandles(ctx: CanvasRenderingContext2D, f: ChartFrame, lo: number, hi: number): void {
  const { ts, ps, bars, theme: T } = f;
  const bw = Math.max(1, Math.min(ts.barSpacing * 0.7, ts.barSpacing - 1));
  const thin = bw < 2.5;
  for (let i = lo; i <= hi; i++) {
    const b = bars[i];
    const x = ts.indexToX(i);
    const up = b.c >= b.o;
    const color = up ? T.up : T.down;
    const yo = ps.toY(b.o);
    const yc = ps.toY(b.c);
    const yh = ps.toY(b.h);
    const yl = ps.toY(b.l);
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px(x), yh);
    ctx.lineTo(px(x), yl);
    ctx.stroke();
    if (thin) continue;
    const top = Math.min(yo, yc);
    const h = Math.max(1, Math.abs(yc - yo));
    if (b.provisional) {
      // forming / unreconciled bar: outlined, dashed
      ctx.fillStyle = T.surface;
      ctx.fillRect(x - bw / 2, top, bw, h);
      ctx.setLineDash([2, 2]);
      ctx.strokeRect(Math.round(x - bw / 2) + 0.5, Math.round(top) + 0.5, Math.round(bw) - 1, Math.max(1, Math.round(h) - 1));
      ctx.setLineDash([]);
    } else {
      ctx.fillRect(x - bw / 2, top, bw, h);
    }
  }
}

function drawLine(
  ctx: CanvasRenderingContext2D,
  f: ChartFrame,
  valueAt: (i: number) => number,
  color: string,
  dash: number[],
  width: number,
  lo: number,
  hi: number,
): void {
  const { ts, ps } = f;
  const gapAfter = new Set(f.gaps.map((g) => g.after));
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineJoin = 'round';
  ctx.setLineDash(dash);
  ctx.beginPath();
  let pen = false;
  const a = Math.max(0, lo - 1);
  const b = Math.min(f.bars.length - 1, hi + 1);
  for (let i = a; i <= b; i++) {
    const v = valueAt(i);
    if (!Number.isFinite(v)) {
      pen = false;
      continue;
    }
    const x = ts.indexToX(i);
    const y = ps.toY(v);
    if (!pen) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
    pen = !gapAfter.has(i); // break the line across explicit data gaps
  }
  ctx.stroke();
  ctx.setLineDash([]);
  // provisional tail: mark the forming last point
  const last = f.bars.length - 1;
  if (last >= lo && last <= hi && f.bars[last]?.provisional) {
    const v = valueAt(last);
    if (Number.isFinite(v)) {
      ctx.beginPath();
      ctx.arc(ts.indexToX(last), ps.toY(v), 3, 0, Math.PI * 2);
      ctx.fillStyle = f.theme.surface;
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = color;
      ctx.stroke();
    }
  }
}

export function drawMarker(
  ctx: CanvasRenderingContext2D,
  shape: SeriesLine['marker'],
  x: number,
  y: number,
  r: number,
  color: string,
  fill: string,
): void {
  ctx.beginPath();
  if (shape === 'circle') ctx.arc(x, y, r, 0, Math.PI * 2);
  else if (shape === 'square') ctx.rect(x - r, y - r, r * 2, r * 2);
  else if (shape === 'triangle') {
    ctx.moveTo(x, y - r * 1.2);
    ctx.lineTo(x + r * 1.1, y + r * 0.8);
    ctx.lineTo(x - r * 1.1, y + r * 0.8);
    ctx.closePath();
  } else {
    ctx.moveTo(x, y - r * 1.3);
    ctx.lineTo(x + r * 1.1, y);
    ctx.lineTo(x, y + r * 1.3);
    ctx.lineTo(x - r * 1.1, y);
    ctx.closePath();
  }
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = 1.75;
  ctx.strokeStyle = color;
  ctx.stroke();
}

function axisLabel(ctx: CanvasRenderingContext2D, L: Layout, y: number, text: string, bg: string, fg: string): void {
  ctx.fillStyle = bg;
  roundRect(ctx, L.plotW + 1, y - 9, L.width - L.plotW - 2, 18, 3);
  ctx.fill();
  ctx.fillStyle = fg;
  ctx.fillText(text, L.plotW + 6, y);
}

function hatch(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, color: string): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.strokeStyle = color;
  ctx.globalAlpha = 0.7;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let k = -h; k < w + h; k += 5) {
    ctx.moveTo(x + k, y);
    ctx.lineTo(x + k + h, y + h);
  }
  ctx.stroke();
  ctx.restore();
}

export function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export { PriceScale };
