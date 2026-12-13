/**
 * Canvas 2D drawing of technical indicators ("studies") computed by domain/indicators.
 * Part of the `indicators` layer (see drawIndicatorsLayer): overlays share the price pane and its
 * scale; separate studies (RSI, MACD) get their own sub-pane between volume and the event strip.
 * The renderer only draws what the frame carries — values are computed in the domain, never here.
 * A missing value (null) breaks the line; nothing is interpolated.
 */
import type { XAxis, YAxis } from '../view/model';
import type { ThemeColors } from './theme';

export interface StudyLine {
  label: string;
  color: string;
  width: number;
  /** Canvas dash pattern ([] = solid). */
  dash: number[];
  /** 'line' (default) or 'histogram' (bars from the pane's zero line, e.g. MACD histogram). */
  style?: 'line' | 'histogram';
  /** Value per primary bar index; null = not defined (warm-up, gap). */
  valueAt: (index: number) => number | null;
}

export interface StudyOverlay {
  id: string;
  label: string;
  lines: StudyLine[];
  /** Fill between two lines of the overlay (e.g. Bollinger upper/lower). */
  band?: { upper: number; lower: number; color: string };
}

export interface StudyPane {
  id: string;
  label: string;
  /** Fixed value range (RSI 0..100); absent = fit to visible values (always includes 0 for MACD). */
  range?: { min: number; max: number };
  includeZero?: boolean;
  /** Dashed reference levels (RSI 30/70). */
  levels?: number[];
  lines: StudyLine[];
}

export interface StudiesFrame {
  /** Drawn on the price pane in price mode only (price units). */
  overlays: StudyOverlay[];
  panes: StudyPane[];
  decimals: number;
}

/** The part of the chart layout the studies need (structural, keeps this module acyclic). */
export interface StudyLayout {
  plotW: number;
  priceTop: number;
  priceH: number;
  studyTop: number;
  studyH: number;
  studyPanes: number;
}

const PANE_GAP = 6;

/** Sub-pane geometry: pane k of n inside [studyTop, studyTop + studyH]. */
export function paneRect(L: StudyLayout, k: number): { top: number; height: number } {
  const n = Math.max(1, L.studyPanes);
  const h = L.studyH / n;
  return { top: L.studyTop + k * h + PANE_GAP, height: Math.max(8, h - PANE_GAP - 2) };
}

/** Min/max of all lines over the visible index range (null-safe). */
export function visibleRange(lines: readonly StudyLine[], lo: number, hi: number): { min: number; max: number } | null {
  let min = Infinity;
  let max = -Infinity;
  for (const l of lines) {
    for (let i = lo; i <= hi; i++) {
      const v = l.valueAt(i);
      if (v === null || !Number.isFinite(v)) continue;
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  return min <= max ? { min, max } : null;
}

export function drawStudies(
  ctx: CanvasRenderingContext2D,
  args: { L: StudyLayout; T: ThemeColors; ts: XAxis; ps: YAxis; studies: StudiesFrame; priceMode: boolean; lo: number; hi: number },
): void {
  const { L, T, ts, ps, studies, lo, hi } = args;
  ctx.save();
  // ---- overlays: price pane, price scale
  if (args.priceMode && studies.overlays.length) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, L.priceTop, L.plotW, L.priceH);
    ctx.clip();
    for (const o of studies.overlays) {
      if (o.band) fillBand(ctx, ts, (v) => ps.toY(v), o.lines[o.band.upper]!, o.lines[o.band.lower]!, o.band.color, lo, hi);
      for (const line of o.lines) strokeLine(ctx, ts, (v) => ps.toY(v), line, lo, hi);
    }
    ctx.restore();
  }
  // ---- separate panes
  studies.panes.forEach((pane, k) => {
    if (k >= L.studyPanes) return;
    const r = paneRect(L, k);
    const fit = pane.range ?? visibleRange(pane.lines, lo, hi) ?? { min: 0, max: 1 };
    let { min, max } = fit;
    if (pane.includeZero) {
      min = Math.min(min, 0);
      max = Math.max(max, 0);
    }
    if (!(max > min)) {
      max = min + 1;
    }
    if (!pane.range) {
      const pad = (max - min) * 0.08;
      min -= pad;
      max += pad;
    }
    const toY = (v: number) => r.top + (1 - (v - min) / (max - min)) * r.height;
    // separator
    ctx.strokeStyle = T.grid;
    ctx.lineWidth = 1;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(0, Math.round(r.top - PANE_GAP / 2) + 0.5);
    ctx.lineTo(L.plotW, Math.round(r.top - PANE_GAP / 2) + 0.5);
    ctx.stroke();
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, r.top, L.plotW, r.height);
    ctx.clip();
    // reference levels and zero line
    const levels = [...(pane.levels ?? []), ...(pane.includeZero ? [0] : [])];
    ctx.strokeStyle = T.muted;
    ctx.globalAlpha = 0.5;
    ctx.setLineDash([3, 3]);
    for (const lv of levels) {
      const y = Math.round(toY(lv)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(L.plotW, y);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
    for (const line of pane.lines) {
      if (line.style === 'histogram') drawHistogram(ctx, ts, toY, line, lo, hi, T);
      else strokeLine(ctx, ts, toY, line, lo, hi);
    }
    ctx.restore();
    // label with the newest visible values
    ctx.font = `600 10px ${T.font}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    let x = 6;
    ctx.fillStyle = T.muted;
    ctx.fillText(pane.label, x, r.top + 2);
    x += ctx.measureText(pane.label).width + 8;
    for (const line of pane.lines) {
      const v = lastValue(line, lo, hi);
      if (v === null) continue;
      const txt = v.toFixed(studies.decimals);
      ctx.fillStyle = line.color;
      ctx.fillText(txt, x, r.top + 2);
      x += ctx.measureText(txt).width + 8;
    }
    // level labels at the right edge
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.font = `10px ${T.font}`;
    ctx.fillStyle = T.muted;
    for (const lv of pane.levels ?? []) ctx.fillText(String(lv), L.plotW - 4, toY(lv));
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  });
  ctx.restore();
}

function lastValue(line: StudyLine, lo: number, hi: number): number | null {
  for (let i = hi; i >= lo; i--) {
    const v = line.valueAt(i);
    if (v !== null && Number.isFinite(v)) return v;
  }
  return null;
}

function strokeLine(ctx: CanvasRenderingContext2D, ts: XAxis, toY: (v: number) => number, line: StudyLine, lo: number, hi: number): void {
  ctx.strokeStyle = line.color;
  ctx.lineWidth = line.width;
  ctx.setLineDash(line.dash);
  ctx.lineJoin = 'round';
  ctx.beginPath();
  let pen = false;
  for (let i = Math.max(0, lo - 1); i <= hi + 1; i++) {
    const v = line.valueAt(i);
    if (v === null || !Number.isFinite(v)) {
      pen = false;
      continue;
    }
    const x = ts.indexToX(i);
    const y = toY(v);
    if (pen) ctx.lineTo(x, y);
    else ctx.moveTo(x, y);
    pen = true;
  }
  ctx.stroke();
  ctx.setLineDash([]);
}

function fillBand(ctx: CanvasRenderingContext2D, ts: XAxis, toY: (v: number) => number, upper: StudyLine, lower: StudyLine, color: string, lo: number, hi: number): void {
  // Fill each contiguous run where both lines are defined.
  let run: number[] = [];
  const flush = () => {
    if (run.length > 1) {
      ctx.beginPath();
      run.forEach((i, k) => (k === 0 ? ctx.moveTo(ts.indexToX(i), toY(upper.valueAt(i)!)) : ctx.lineTo(ts.indexToX(i), toY(upper.valueAt(i)!))));
      for (let k = run.length - 1; k >= 0; k--) ctx.lineTo(ts.indexToX(run[k]!), toY(lower.valueAt(run[k]!)!));
      ctx.closePath();
      ctx.fillStyle = color;
      ctx.globalAlpha = 0.08;
      ctx.fill();
      ctx.globalAlpha = 1;
    }
    run = [];
  };
  for (let i = Math.max(0, lo - 1); i <= hi + 1; i++) {
    const u = upper.valueAt(i);
    const l = lower.valueAt(i);
    if (u === null || l === null || !Number.isFinite(u) || !Number.isFinite(l)) flush();
    else run.push(i);
  }
  flush();
}

function drawHistogram(ctx: CanvasRenderingContext2D, ts: XAxis, toY: (v: number) => number, line: StudyLine, lo: number, hi: number, T: ThemeColors): void {
  const w = Math.max(1, Math.min(8, ts.barSpacing * 0.6));
  const y0 = toY(0);
  for (let i = lo; i <= hi; i++) {
    const v = line.valueAt(i);
    if (v === null || !Number.isFinite(v)) continue;
    const y = toY(v);
    ctx.fillStyle = v >= 0 ? T.up : T.down;
    ctx.globalAlpha = 0.55;
    ctx.fillRect(ts.indexToX(i) - w / 2, Math.min(y, y0), w, Math.max(1, Math.abs(y - y0)));
  }
  ctx.globalAlpha = 1;
}
