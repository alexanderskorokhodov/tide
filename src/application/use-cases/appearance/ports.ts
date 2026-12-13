/**
 * Application ports (Dependency Inversion): what the extension use cases need from a host chart.
 * Implemented by adapters (Tide SDK bridge, in-memory test double, playground preview).
 */
import type { ChartProfile, ChartType, LayerVisibility, LineStyle, PriceScaleMode, ThemeColors, TimeScaleConfiguration } from '../../../domain/appearance';
import type { IndicatorKind } from '../../../domain/indicators';

/** What the concrete chart can actually render. Used to report target-level gaps in previews. */
export interface TargetCapabilities {
  readonly name: string;
  readonly themeModes: readonly ('light' | 'dark')[];
  readonly themeColors: readonly (keyof ThemeColors)[];
  readonly gridStyles: readonly LineStyle[];
  readonly gridVisibility: boolean;
  readonly chartTypes: readonly ChartType[];
  readonly candleStyleToggles: boolean;
  readonly priceScaleModes: readonly PriceScaleMode[];
  readonly priceScalePositions: readonly ('left' | 'right')[];
  readonly timeScale: readonly (keyof TimeScaleConfiguration)[];
  readonly layers: readonly (keyof LayerVisibility)[];
  readonly indicatorKinds: readonly IndicatorKind[];
}

export interface ProfileTargetPort {
  capabilities(): TargetCapabilities;
  /**
   * Apply the whole profile. Must either apply everything it supports or throw; the session then
   * re-applies the previous profile (compensating action) to keep the chart consistent.
   */
  apply(profile: ChartProfile): void;
}
