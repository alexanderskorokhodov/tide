/**
 * presentation/render-model: the plot contract between the domain and the canvas adapter.
 * Pure (no DOM, no Intl, no canvas): it projects domain/charting and domain/research into the
 * axes, ticks and point shapes the renderer draws, and declares the formatter contract that
 * the composition root implements. Adapters depend on this module, never on the domain.
 */
import type { Bar, Interval, ZoneRules } from '../core/shared';
import { PriceScale, decimalsFor, niceStep, selectTimeTicks, type TimeTick } from '../core/charting';
import type { TrajectoryPoint } from '../core/research';

/** Horizontal axis: logical bar index → pixel x (implemented by domain/charting TimeScale). */
export interface XAxis {
  readonly barSpacing: number;
  indexToX(i: number): number;
  visibleRange(): { from: number; to: number };
}

/** Vertical axis: value ↔ pixel y within [top, top + height]. */
export interface YAxis {
  top: number;
  height: number;
  min: number;
  max: number;
  setRange(r: { min: number; max: number }, padding?: number): void;
  toY(v: number): number;
  fromY(y: number): number;
  ticks(minSpacingPx?: number): number[];
}

export const createYAxis = (): YAxis => new PriceScale();

/** Decimals that make consecutive ticks of the given step distinguishable. */
export const tickDecimals = (step: number): number => decimalsFor(step);
export const niceTickStep = (span: number): number => niceStep(span);

export type AxisTick = TimeTick;

/** Time-axis labels for the visible slice, chosen by calendar boundary weight. */
export function timeAxisTicks(bars: readonly Bar[], from: number, to: number, interval: Interval, zone: ZoneRules, xOf: (i: number) => number, minSpacingPx: number): AxisTick[] {
  return selectTimeTicks(bars, from, to, interval, zone, xOf, minSpacingPx);
}

/** One point of an event-relative trajectory (session k → % vs session −1 close, or missing). */
export type EventPoint = TrajectoryPoint;

/** Display formatting contract; implemented by the composition root (locale-aware). */
export interface Formatters {
  locale: string;
  tz: string;
  /** Full label for the inspector. */
  barTime(t: number, interval: Interval): string;
  /** Short axis label by tick weight. */
  axis(t: number, interval: Interval, weight: number): string;
  date(dayKey: number): string;
  dateShort(dayKey: number): string;
  time(utc: number): string;
  price(v: number, decimals: number): string;
  pct(v: number): string;
  pp(v: number): string;
  volume(v: number | null): string;
}
