/**
 * Public entry of domain/shared in the target layout (src/domain/*). Holds the diagnostics/Result kernel
 * used by the Indicators, Appearance and Compatibility contexts (ported from Tide Extensions).
 * The legacy shared kernel (types, time) stays at src/core/shared.ts until the G2 move.
 */
export * from './diagnostics';
