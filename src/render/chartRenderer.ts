/**
 * Canvas 2D drawing for the main chart. Receives a prepared frame description and draws only the
 * visible slice. Drawing is split by the logical layers of the Renderer Contract
 * (src/view/renderer.ts): `series` (grid + primary series), `indicators` (gaps, anchor, comparison
 * lines, volume, events), `scales` (axes, labels, last value) and `crosshair`. The Canvas 2D
 * adapter (./canvas2dRenderer.ts) gives each layer its own surface. No animation loop: drawing
 * happens only when a layer is invalidated.
 */
import type { Bar, ChartType, Interval, ZoneRules } from '../core/shared';
import { niceTickStep, tickDecimals, timeAxisTicks, type AxisTick, type Formatters, type XAxis, type YAxis } from '../view/model';
import type { ThemeColors } from './theme';
import { drawStudies, type StudiesFrame } from './studies';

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
  /** indicator sub-panes (RSI, MACD…) between volume and the event strip; 0 height when none */
  studyTop: number;
  studyH: number;
  studyPanes: number;
  /** event marker strip */
  eventTop: number;
  eventH: number;
  timeTop: number;
}

/**
 * Price-axis width that holds `longest` characters of an 11 px tabular-figure label plus padding
 * (labels start 6 px right of the plot edge). Never narrower than PRICE_AXIS_W.
 */
export function priceAxisWidth(longest: number): number {
  return Math.min(120, Math.max(PRICE_AXIS_W, Math.ceil(longest * 6.9) + 14));
}

export function computeLayout(width: number, height: number, volume: boolean, events: boolean, studyPanes = 0, axisW = PRICE_AXIS_W): Layout {
  const plotW = Math.max(10, width - axisW);
  const timeTop = height - TIME_AXIS_H;
  const eventH = events ? EVENT_STRIP_H : 0;
  const eventTop = timeTop - eventH;
  const avail = eventTop - 8;
  // Each indicator pane ~17 % of the plot (48–110 px); together never more than 45 % of it.
  const panes = Math.max(0, Math.floor(studyPanes));
  const paneH = panes ? Math.min(Math.min(110, Math.max(48, avail * 0.17)), (avail * 0.45) / panes) : 0;
  const studyH = Math.round(paneH * panes);
  const studyTop = eventTop - studyH;
  const volH = volume ? Math.round(Math.min(90, Math.max(28, avail * 0.18))) : 0;
  const volTop = studyTop - volH;
  return { width, height, plotW, priceTop: 8, priceH: Math.max(10, volTop - 8 - (volume ? 6 : 0)), volTop, volH, studyTop, studyH, studyPanes: studyH > 0 ? panes : 0, eventTop, eventH, timeTop };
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
  /** Event shown for this bar (the most important one when several fall on it). */
  id: string;
  /** All events on this bar, primary first. */
  ids: string[];
  /** One letter for the primary event's type. */
  letter: string;
  /** Direction colour: up / down / neutral. */
  tone: 'up' | 'down' | null;
  selected: boolean;
  excluded: boolean;
}

/** A Signal Engine occurrence projected onto a bar (ADR-0013). Not a MarketEvent: drawn on the price, not in the event strip. */
export interface SignalMark {
  id: string;
  index: number;
  /** Price of the observation that completed the move. */
  price: number;
  /** Percent (5 = +5 %). */
  changePct: number;
  direction: 'up' | 'down';
}

export interface ChartFrame {
  layout: Layout;
  dpr: number;
  theme: ThemeColors;
  fmt: Formatters;
  zone: ZoneRules;
  interval: Interval;
  chartType: ChartType;
  bars: readonly Bar[];
  ts: XAxis;
  ps: YAxis;
  /** 'price' = absolute prices; 'percent' = return from anchor. */
  mode: 'price' | 'percent';
  /** Percent mode: primary + compare lines. */
  lines: SeriesLine[];
  volume: boolean;
  gaps: GapMark[];
  events: EventMark[];
  /** Signal Engine occurrences for the primary symbol (optional: absent = none). */
  signals?: SignalMark[];
  /** Technical indicators (domain/indicators) projected onto bar indices (optional: absent = none). */
  studies?: StudiesFrame;
  anchorIndex: number | null;
  anchorLabel: string | null;
  showLastPrice: boolean;
  loadingLeft: boolean;
  historyStart: boolean;
  /** Localized edge labels (ADR-0016); English when absent. */
  edgeLabels?: { loading: string; start: string };
  priceDecimals: number;
  watermark: string | null;
  /** A just-loaded history page fading in: bars with index < `index` drawn at `alpha` (0..1). */
  fade?: { index: number; alpha: number } | null;
}

export interface CrosshairFrame {
  layout: Layout;
  dpr: number;
  theme: ThemeColors;
  fmt: Formatters;
  interval: Interval;
  ts: XAxis;
  ps: YAxis;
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

/** Geometry shared by all layers of one frame: computed once, reused for partial (tail) repaints. */
export interface FrameGeometry {
  /** Visible bar index range, clamped to the data. */
  lo: number;
  hi: number;
  priceTicks: number[];
  /** Decimals for price-axis labels. */
  decimals: number;
  timeTicks: AxisTick[];
}

export function frameGeometry(f: ChartFrame): FrameGeometry {
  const { layout: L, ts, ps, bars } = f;
  const { from, to } = ts.visibleRange();
  const lo = Math.max(0, from);
  const hi = Math.min(bars.length - 1, to);
  const priceTicks = ps.ticks(Math.max(28, L.priceH / 8));
  const step = priceTicks.length > 1 ? priceTicks[1] - priceTicks[0] : niceTickStep(ps.max - ps.min);
  const decimals = f.mode === 'percent' ? tickDecimals(step) : Math.max(f.priceDecimals, tickDecimals(step));
  const timeTicks = timeAxisTicks(bars, lo, hi, f.interval, f.zone, (i) => ts.indexToX(i), 84);
  return { lo, hi, priceTicks, decimals, timeTicks };
}

/** Region of the `series` layer to repaint for a forming-bar update; null = nothing visible changed. */
export interface TailDamage {
  x0: number;
  x1: number;
  lo: number;
  hi: number;
}

/**
 * Damage of a tail-only frame (newest bar changed in place, geometry unchanged): the columns of
 * the last two bars up to the right edge of the plot. Candles of other bars are left untouched.
 */
export function tailDamage(f: ChartFrame, g: FrameGeometry): TailDamage | null {
  const last = f.bars.length - 1;
  if (last < 0 || last < g.lo || last > g.hi) return null;
  const { ts, layout: L } = f;
  const xl = ts.indexToX(last);
  const xp = last > 0 ? ts.indexToX(last - 1) : xl - ts.barSpacing;
  const pointMode = f.mode === 'percent' || f.chartType === 'line';
  // lines: the segment (last-1 → last) plus end marker; candles: from the midpoint to the left neighbour
  const x0 = Math.floor(pointMode ? Math.min(xp - 2, xl - 8) : (xp + xl) / 2);
  return { x0: Math.max(0, x0), x1: L.plotW, lo: Math.max(0, last - 1), hi: last };
}

function beginLayer(ctx: CanvasRenderingContext2D, T: ThemeColors): void {
  ctx.font = `11px ${T.font}`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.lineWidth = 1;
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
}

/**
 * Layer `series`: grid, percent zero line, watermark and the PRIMARY series (candles, line, or
 * the primary return line). With `damage`, only that region is cleared and repainted.
 */
export function drawSeriesLayer(ctx: CanvasRenderingContext2D, f: ChartFrame, g: FrameGeometry, damage?: TailDamage): void {
  const { layout: L, theme: T, ts, ps } = f;
  beginLayer(ctx, T);
  ctx.save();
  ctx.beginPath();
  if (damage) {
    ctx.clearRect(damage.x0, 0, damage.x1 - damage.x0, L.timeTop);
    ctx.rect(damage.x0, 0, damage.x1 - damage.x0, L.timeTop);
  } else ctx.rect(0, 0, L.plotW, L.timeTop);
  ctx.clip();

  // ---- grid
  ctx.strokeStyle = T.grid;
  ctx.beginPath();
  for (const v of g.priceTicks) {
    const y = px(ps.toY(v));
    if (y < L.priceTop || y > L.priceTop + L.priceH) continue;
    ctx.moveTo(0, y);
    ctx.lineTo(L.plotW, y);
  }
  for (const tk of g.timeTicks) {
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

  // ---- watermark (only without data, never repainted partially)
  if (f.watermark && !damage) {
    ctx.fillStyle = T.grid;
    ctx.font = `600 ${Math.max(14, Math.min(28, L.plotW / 18))}px ${T.font}`;
    ctx.textAlign = 'center';
    ctx.fillText(f.watermark, L.plotW / 2, L.priceTop + L.priceH / 2);
    ctx.textAlign = 'left';
    ctx.font = `11px ${T.font}`;
  }

  // ---- primary series
  const lo = damage ? damage.lo : g.lo;
  const hi = damage ? damage.hi : g.hi;
  const line = f.mode === 'percent' ? f.lines[0] : null;
  const paint = (a: number, b: number): void => {
    if (a > b) return;
    if (f.mode === 'percent') {
      if (line) drawLine(ctx, f, line.valueAt, line.color, line.dash, 1.75, a, b);
    } else if (f.chartType === 'line') {
      const bars = f.bars;
      drawLine(ctx, f, (i) => bars[i].c, T.accent, [], 1.75, a, b);
    } else drawCandles(ctx, f, a, b);
  };
  const fade = f.fade && f.fade.alpha < 1 && f.fade.index > lo ? f.fade : null;
  if (fade) {
    // older bars that just arrived appear gradually; the rest is drawn as usual
    ctx.globalAlpha = Math.max(0, fade.alpha);
    paint(lo, Math.min(hi, fade.index - 1));
    ctx.globalAlpha = 1;
    // a line joins its faded part from the previous point; candles start exactly at the boundary
    paint(Math.max(lo, fade.index - (f.mode === 'percent' || f.chartType === 'line' ? 1 : 0)), hi);
  } else paint(lo, hi);
  if (line) drawEndMarker(ctx, f, line, g.lo, g.hi);
  ctx.restore();
}

/**
 * Layer `indicators`: everything derived or annotated on top of the primary series — explicit
 * gap hatching (never interpolated), anchor marker, comparison lines, volume, event markers,
 * lazy-history hints. Volume of unknown size is drawn as "unknown", never as zero.
 */
export function drawIndicatorsLayer(ctx: CanvasRenderingContext2D, f: ChartFrame, g: FrameGeometry): void {
  const { layout: L, theme: T, ts, bars } = f;
  const { lo, hi } = g;
  beginLayer(ctx, T);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, L.plotW, L.timeTop);
  ctx.clip();

  // ---- gaps (explicit, hatched, never interpolated)
  for (const gap of f.gaps) {
    if (gap.after < lo - 1 || gap.after > hi) continue;
    const x = (ts.indexToX(gap.after) + ts.indexToX(gap.after + 1)) / 2;
    const w = Math.max(3, ts.barSpacing * 0.7);
    hatch(ctx, x - w / 2, L.priceTop, w, L.eventTop - L.priceTop, gap.repaired ? T.muted : T.gap);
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
      // at the foot of the price pane: the top-left belongs to the legend, which would cover it
      const ty = L.priceTop + L.priceH - 18;
      ctx.fillStyle = T.anchor;
      roundRect(ctx, lx, ty, w, 16, 3);
      ctx.fill();
      ctx.fillStyle = T.surface;
      ctx.fillText(f.anchorLabel, lx + 5, ty + 8);
      ctx.font = `11px ${T.font}`;
    }
  }

  // ---- comparison lines (percent mode; line 0 is the primary series on the `series` layer)
  if (f.mode === 'percent') {
    for (let k = 1; k < f.lines.length; k++) drawLine(ctx, f, f.lines[k].valueAt, f.lines[k].color, f.lines[k].dash, 1.75, lo, hi);
    for (let k = 1; k < f.lines.length; k++) drawEndMarker(ctx, f, f.lines[k], lo, hi);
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
      const c = e.tone === 'up' ? T.up : e.tone === 'down' ? T.down : T.event;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = e.excluded ? T.surface : c;
      ctx.fill();
      ctx.lineWidth = e.selected ? 2 : 1;
      ctx.strokeStyle = e.selected ? T.focus : c;
      ctx.stroke();
      ctx.fillStyle = e.excluded ? c : T.surface;
      ctx.font = `700 8px ${T.font}`;
      ctx.textAlign = 'center';
      ctx.fillText(e.excluded ? '?' : e.letter, x, y + 0.5);
      if (e.ids.length > 1 && ts.barSpacing >= 10) {
        // several events in one session: a small count to the right
        ctx.fillStyle = T.muted;
        ctx.font = `600 8px ${T.font}`;
        ctx.textAlign = 'left';
        ctx.fillText(`${e.ids.length}`, x + r + 1, y - 3);
      }
      ctx.textAlign = 'left';
      ctx.font = `11px ${T.font}`;
    }
  }

  // ---- signal markers (ADR-0013): a triangle pointing at the price that completed the move.
  // Price mode: at that observation's price; percent mode: on the primary line at that bar.
  if (f.signals?.length) {
    ctx.font = `600 9px ${T.font}`;
    for (const sg of f.signals) {
      if (sg.index < lo || sg.index > hi) continue;
      const v = f.mode === 'price' ? sg.price : (f.lines[0]?.valueAt(sg.index) ?? NaN);
      if (!Number.isFinite(v)) continue;
      const x = ts.indexToX(sg.index);
      const y = f.ps.toY(v);
      const up = sg.direction === 'up';
      const tip = up ? y + 4 : y - 4; // the tip touches the price from below (up) / above (down)
      const base = up ? tip + 8 : tip - 8;
      const c = up ? T.up : T.down;
      ctx.beginPath();
      ctx.moveTo(x, tip);
      ctx.lineTo(x + 5, base);
      ctx.lineTo(x - 5, base);
      ctx.closePath();
      ctx.fillStyle = c;
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = T.surface;
      ctx.stroke();
      ctx.fillStyle = c;
      ctx.textAlign = 'center';
      ctx.fillText(f.fmt.pct(sg.changePct), x, up ? base + 7 : base - 7);
    }
    ctx.textAlign = 'left';
    ctx.font = `11px ${T.font}`;
  }

  // ---- technical indicators: overlays on the price pane (price mode), sub-panes below volume
  if (f.studies && (f.studies.overlays.length || f.studies.panes.length)) {
    drawStudies(ctx, { L, T, ts, ps: f.ps, studies: f.studies, priceMode: f.mode === 'price', lo, hi });
  }

  // ---- lazy history loading indicator / start of history
  if (f.loadingLeft || f.historyStart) {
    const x0 = ts.indexToX(0) - ts.barSpacing;
    if (x0 > 0) {
      ctx.fillStyle = T.muted;
      ctx.textAlign = 'right';
      ctx.fillText(f.loadingLeft ? (f.edgeLabels?.loading ?? 'Loading history…') : (f.edgeLabels?.start ?? 'Start of available history'), Math.max(110, x0 - 4), L.priceTop + 14);
      ctx.textAlign = 'left';
    }
  }
  ctx.restore();
}

/** Layer `scales`: axis strips, price and time labels, the last-value line and label. */
export function drawScalesLayer(ctx: CanvasRenderingContext2D, f: ChartFrame, g: FrameGeometry): void {
  const { layout: L, theme: T, ts, ps, bars } = f;
  beginLayer(ctx, T);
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
  for (const v of g.priceTicks) {
    const y = ps.toY(v);
    if (y < L.priceTop + 6 || y > L.priceTop + L.priceH - 4) continue;
    const label = f.mode === 'percent' ? f.fmt.pct(v) : f.fmt.price(v, g.decimals);
    ctx.fillText(label, L.plotW + 6, y);
  }
  for (const tk of g.timeTicks) {
    const x = ts.indexToX(tk.index);
    const label = f.fmt.axis(tk.t, f.interval, tk.weight);
    ctx.font = tk.weight >= 6 ? `600 11px ${T.font}` : `11px ${T.font}`;
    const w = ctx.measureText(label).width;
    if (x - w / 2 < 0 || x + w / 2 > L.plotW) continue;
    ctx.fillText(label, x - w / 2, L.timeTop + TIME_AXIS_H / 2);
  }
  ctx.font = `11px ${T.font}`;

  // ---- last value line + label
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

/** All chart layers onto one context (single-surface hosts, export, tests). */
export function drawChart(ctx: CanvasRenderingContext2D, f: ChartFrame): void {
  const g = frameGeometry(f);
  drawSeriesLayer(ctx, f, g);
  drawIndicatorsLayer(ctx, f, g);
  drawScalesLayer(ctx, f, g);
}

function drawEndMarker(ctx: CanvasRenderingContext2D, f: ChartFrame, line: SeriesLine, lo: number, hi: number): void {
  let li = hi;
  while (li >= lo && !Number.isFinite(line.valueAt(li))) li--;
  if (li < lo) return;
  drawMarker(ctx, line.marker, f.ts.indexToX(li), f.ps.toY(line.valueAt(li)), 3.5, line.color, f.theme.surface);
}

/**
 * `g`: geometry of the scales layer currently on screen. With it, axis labels that the crosshair
 * tags would only partly cover are masked whole, so no fragment of a label peeks out from under a
 * tag. The scales layer itself is not repainted on hover.
 */
export function drawCrosshair(ctx: CanvasRenderingContext2D, c: CrosshairFrame, g?: Pick<FrameGeometry, 'timeTicks' | 'priceTicks'>): void {
  const { layout: L, theme: T } = c;
  if (c.index === null) return;
  const x = c.ts.indexToX(c.index);
  if (x < 0 || x > L.plotW) return;
  ctx.font = `11px ${T.font}`;
  ctx.textBaseline = 'middle';
  const yTag = c.y !== null && c.y >= L.priceTop && c.y <= L.priceTop + L.priceH ? c.y : null;
  if (g && yTag !== null) {
    ctx.fillStyle = T.surface;
    for (const v of g.priceTicks) {
      const ty = c.ps.toY(v);
      if (Math.abs(ty - yTag) < 16) ctx.fillRect(L.plotW + 1, ty - 8, L.width - L.plotW - 1, 16);
    }
  }
  if (g && c.barT !== null) {
    const tag = ctx.measureText(c.fmt.barTime(c.barT, c.interval)).width + 10;
    const tl = Math.min(Math.max(0, x - tag / 2), L.plotW - tag);
    ctx.fillStyle = T.surface;
    for (const tk of g.timeTicks) {
      const tx = c.ts.indexToX(tk.index);
      ctx.font = tk.weight >= 6 ? `600 11px ${T.font}` : `11px ${T.font}`;
      const w = ctx.measureText(c.fmt.axis(tk.t, c.interval, tk.weight)).width;
      if (tx + w / 2 + 4 > tl && tx - w / 2 - 4 < tl + tag) ctx.fillRect(tx - w / 2 - 2, L.timeTop + 1, w + 4, TIME_AXIS_H - 1);
    }
    ctx.font = `11px ${T.font}`;
  }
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

/** Relative luminance (WCAG) of '#rgb', '#rrggbb' or 'rgb(r, g, b)'; null if unparsed. */
function luminance(color: string): number | null {
  let rgb: number[] | null = null;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (hex) {
    const v = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join('') : hex[1];
    rgb = [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16));
  } else {
    const m = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(color);
    if (m) rgb = [m[1], m[2], m[3]].map(Number);
  }
  if (!rgb) return null;
  const [r, g, b] = rgb.map((c) => {
    const x = c / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Text colour that stays readable on `bg`: the given one, or near-black on light fills (e.g. brand green). */
function readableOn(bg: string, fg: string): string {
  const lb = luminance(bg);
  const lf = luminance(fg);
  if (lb === null || lf === null) return fg;
  const ratio = (Math.max(lb, lf) + 0.05) / (Math.min(lb, lf) + 0.05);
  return ratio >= 4.5 ? fg : lb > 0.18 ? '#111418' : '#ffffff';
}

function axisLabel(ctx: CanvasRenderingContext2D, L: Layout, y: number, text: string, bg: string, fg: string): void {
  ctx.fillStyle = bg;
  roundRect(ctx, L.plotW + 1, y - 9, L.width - L.plotW - 2, 18, 3);
  ctx.fill();
  ctx.fillStyle = readableOn(bg, fg);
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

