/**
 * Chart Profiles bounded context — the user's portable *appearance and analysis-layer* preferences.
 *
 * A ChartProfile is deliberately separate from ResearchSession (anchor, comparison, events),
 * from market data and from accounts: it never contains bars, symbols' prices, API keys,
 * credentials or host identity. Its JSON form is Tide's own versioned format
 * ("tide.chart-profile"); external formats are translated into it by import adapters.
 */
import type { IndicatorSpec } from '../indicators';

export const PROFILE_FORMAT = 'tide.chart-profile';
export const PROFILE_SCHEMA_VERSION = 2;

/** Normalized color: lowercase #rrggbb or #rrggbbaa. Nothing else reaches a renderer. */
export type Color = string;

export type ThemeMode = 'light' | 'dark';
export type LineStyle = 'solid' | 'dashed' | 'dotted';
export type ChartType = 'candles' | 'bars' | 'line' | 'area';
export type PriceScaleMode = 'linear' | 'log' | 'percent';
export type HourCycle = 'h23' | 'h12';

export interface ThemeColors {
  readonly background: Color;
  readonly text: Color;
  readonly mutedText: Color;
  readonly grid: Color;
  readonly crosshair: Color;
  readonly accent: Color;
  readonly candleUp: Color;
  readonly candleDown: Color;
  readonly wickUp: Color;
  readonly wickDown: Color;
  readonly borderUp: Color;
  readonly borderDown: Color;
  readonly line: Color;
}

export const THEME_COLOR_KEYS: readonly (keyof ThemeColors)[] = [
  'background', 'text', 'mutedText', 'grid', 'crosshair', 'accent', 'candleUp', 'candleDown', 'wickUp', 'wickDown', 'borderUp', 'borderDown', 'line',
];

export interface GridLines {
  readonly visible: boolean;
  readonly style: LineStyle;
}

export interface ThemeConfiguration {
  readonly mode: ThemeMode;
  readonly colors: ThemeColors;
  readonly grid: { readonly vertical: GridLines; readonly horizontal: GridLines };
}

export interface ChartAppearance {
  readonly type: ChartType;
  readonly candleStyle: { readonly showWicks: boolean; readonly showBorders: boolean };
}

export interface PriceScaleConfiguration {
  readonly mode: PriceScaleMode;
  readonly position: 'left' | 'right';
  readonly autoScale: boolean;
}

export interface TimeScaleConfiguration {
  /** Empty space right of the last bar, in bars [0, 100]. */
  readonly rightOffsetBars: number;
  /** Preferred distance between bars, CSS px [1, 50]. */
  readonly barSpacingPx: number;
  readonly showSeconds: boolean;
  readonly hourCycle: HourCycle;
}

export interface IndicatorStyle {
  /** Color per output id of the indicator (e.g. { value } or { macd, signal, histogram }). */
  readonly colors: Readonly<Record<string, Color>>;
  readonly lineWidth: number;
  readonly lineStyle: LineStyle;
}

export interface IndicatorConfiguration {
  /** Profile-local id, [a-z0-9_-]{1,32}, unique within the profile. */
  readonly id: string;
  readonly spec: IndicatorSpec;
  readonly visible: boolean;
  readonly style: IndicatorStyle;
}

export interface LayerVisibility {
  readonly grid: boolean;
  readonly volume: boolean;
  readonly crosshair: boolean;
  readonly indicators: boolean;
  readonly events: boolean;
}

export const LAYER_KEYS: readonly (keyof LayerVisibility)[] = ['grid', 'volume', 'crosshair', 'indicators', 'events'];

/** ProfileVersion: schema version of the format + user-visible revision counter of the content. */
export interface ProfileVersion {
  readonly schemaVersion: typeof PROFILE_SCHEMA_VERSION;
  readonly revision: number;
}

export interface ChartProfile {
  readonly format: typeof PROFILE_FORMAT;
  readonly version: ProfileVersion;
  readonly name: string;
  readonly theme: ThemeConfiguration;
  readonly chart: ChartAppearance;
  readonly priceScale: PriceScaleConfiguration;
  readonly timeScale: TimeScaleConfiguration;
  readonly indicators: readonly IndicatorConfiguration[];
  readonly layers: LayerVisibility;
}

export const LIMITS = Object.freeze({
  maxBytes: 64 * 1024,
  maxDepth: 12,
  maxNodes: 4000,
  maxArrayLength: 64,
  maxStringLength: 200,
  maxNameLength: 80,
  maxIndicators: 16,
  maxRevision: 1_000_000,
});

/** Defaults mirror Tide's own design tokens (tide/src/sdk/tide.css, read-only), not a third-party palette. */
const DARK: ThemeColors = {
  background: '#16171a',
  text: '#ececef',
  mutedText: '#9a9aa2',
  grid: '#26282d',
  crosshair: '#9a9aa2',
  accent: '#4c9bff',
  candleUp: '#34c17a',
  candleDown: '#ff5f73',
  wickUp: '#34c17a',
  wickDown: '#ff5f73',
  borderUp: '#34c17a',
  borderDown: '#ff5f73',
  line: '#4c9bff',
};

const LIGHT: ThemeColors = {
  background: '#ffffff',
  text: '#1d1d1f',
  mutedText: '#6e6e73',
  grid: '#ececf0',
  crosshair: '#6e6e73',
  accent: '#0a66d6',
  candleUp: '#1a7f4b',
  candleDown: '#c4314b',
  wickUp: '#1a7f4b',
  wickDown: '#c4314b',
  borderUp: '#1a7f4b',
  borderDown: '#c4314b',
  line: '#0a66d6',
};

export function defaultThemeColors(mode: ThemeMode): ThemeColors {
  return { ...(mode === 'dark' ? DARK : LIGHT) };
}

export function defaultProfile(mode: ThemeMode = 'light', name = mode === 'dark' ? 'Tide dark' : 'Tide light'): ChartProfile {
  return {
    format: PROFILE_FORMAT,
    version: { schemaVersion: PROFILE_SCHEMA_VERSION, revision: 0 },
    name,
    theme: {
      mode,
      colors: defaultThemeColors(mode),
      grid: { vertical: { visible: true, style: 'solid' }, horizontal: { visible: true, style: 'solid' } },
    },
    chart: { type: 'candles', candleStyle: { showWicks: true, showBorders: true } },
    priceScale: { mode: 'linear', position: 'right', autoScale: true },
    timeScale: { rightOffsetBars: 5, barSpacingPx: 8, showSeconds: false, hourCycle: 'h23' },
    indicators: [],
    layers: { grid: true, volume: true, crosshair: true, indicators: true, events: true },
  };
}
