/**
 * Bridge from ChartProfile to the Tide widget (ProfileTargetPort implementation, composition layer).
 * Ported from Tide Extensions (adapters/tide-host); the widget injects its own capabilities:
 *  - colors are CSS custom properties `--tide-*` defined on the `.tide` root element and read by
 *    the Canvas renderer on mount / theme change (readTheme);
 *  - `Tide.setChartType('candles' | 'line')` exists; no public API for grid style, price-scale mode,
 *    time-scale spacing, layer toggles or indicator overlays at runtime.
 * The adapter does not import the SDK: the host injects the two capabilities it has, keeping this
 * module free of DOM and of a compile-time dependency on another agent's code.
 */
import type { ProfileTargetPort, TargetCapabilities } from '../application/use-cases/appearance';
import type { ChartProfile, ThemeColors } from '../domain/appearance';
import type { IndicatorConfiguration } from '../domain/appearance';
import { INDICATOR_KINDS } from '../domain/indicators';

/** ThemeColors key → Tide CSS token(s). Keys absent here are not rendered separately by Tide v0.1. */
export const TIDE_TOKEN_MAP: Readonly<Partial<Record<keyof ThemeColors, readonly string[]>>> = Object.freeze({
  background: ['--tide-surface'],
  text: ['--tide-text'],
  mutedText: ['--tide-muted'],
  grid: ['--tide-grid'],
  crosshair: ['--tide-crosshair'],
  accent: ['--tide-accent', '--tide-focus'],
  candleUp: ['--tide-up'],
  candleDown: ['--tide-down'],
});

/** Pure mapping, usable by any host (also by a Flutter host to build its own theme object). */
export function profileToTideCssVariables(profile: ChartProfile): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [key, tokens] of Object.entries(TIDE_TOKEN_MAP) as [keyof ThemeColors, readonly string[]][]) {
    for (const t of tokens) vars[t] = profile.theme.colors[key];
  }
  return vars;
}

export interface TideHostBindings {
  /** Writes CSS variables on the `.tide` root (inline style wins over the stylesheet defaults). */
  readonly writeCssVariables: (vars: Readonly<Record<string, string>>, mode: 'light' | 'dark') => void;
  /** Tide SDK `setChartType`. */
  readonly setChartType?: (type: 'candles' | 'line') => void;
  /** Optional: host-side indicator layer (Tide v0.1 has none). Receives visible configurations. */
  readonly setIndicators?: (indicators: readonly IndicatorConfiguration[]) => void;
}

export function tideHostCapabilities(bindings: TideHostBindings): TargetCapabilities {
  return {
    name: 'Tide SDK v0.1',
    themeModes: ['light', 'dark'],
    themeColors: Object.keys(TIDE_TOKEN_MAP) as (keyof ThemeColors)[],
    gridStyles: ['solid'],
    gridVisibility: false,
    chartTypes: bindings.setChartType ? ['candles', 'line'] : [],
    candleStyleToggles: false,
    priceScaleModes: ['linear'],
    priceScalePositions: ['right'],
    timeScale: [],
    layers: bindings.setIndicators ? ['indicators'] : [],
    indicatorKinds: bindings.setIndicators ? INDICATOR_KINDS : [],
  };
}

export function createTideHostTarget(bindings: TideHostBindings): ProfileTargetPort {
  return {
    capabilities: () => tideHostCapabilities(bindings),
    apply(profile) {
      bindings.writeCssVariables(profileToTideCssVariables(profile), profile.theme.mode);
      const t = profile.chart.type;
      if (bindings.setChartType && (t === 'candles' || t === 'line')) bindings.setChartType(t);
      if (bindings.setIndicators) bindings.setIndicators(profile.layers.indicators ? profile.indicators.filter((i) => i.visible) : []);
    },
  };
}
