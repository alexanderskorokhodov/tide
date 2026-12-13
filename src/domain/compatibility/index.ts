/**
 * Compatibility bounded context — the language for importing EXTERNAL representations
 * (Pine Script subset, third-party chart settings) into Tide's own contracts.
 *
 * Rules (ADR-004):
 *  - an import result is 'complete' only when every construct of the source was mapped with a
 *    declared fidelity; otherwise it is 'partial' (lossy, every loss listed) or 'rejected';
 *  - importers that compute numbers (indicator scripts) never return 'partial': an unknown
 *    operation would change the math, so they reject;
 *  - external formats never leak into the domain model: adapters translate into IndicatorSpec /
 *    ChartProfile and attach a CompatibilityReport.
 */
import type { Diagnostic } from '../shared';
import { hasErrors } from '../shared';

export type ImportFormat = 'tide.chart-profile' | 'pine-script-subset' | 'tradingview.advanced-charts.overrides';

export interface ImportRequest {
  readonly format: ImportFormat;
  /** Raw text as provided by the user/host. Treated strictly as data. */
  readonly content: string;
  /** Free-text provenance for the report, e.g. "user-authored", "synthetic test fixture". */
  readonly provenance?: string;
}

/**
 * Fidelity of one mapping:
 *  - exact: same meaning and same values;
 *  - equivalent: same documented formula/meaning, numeric parity with the source platform not
 *    verified on real data (e.g. Pine ta.ema reference pseudo-code vs Tide EMA seed 'first');
 *  - approximate: representable with a documented loss (e.g. gradient background → solid color);
 *  - unsupported: not mapped; listed in `unsupported`.
 */
export type Fidelity = 'exact' | 'equivalent' | 'approximate' | 'unsupported';

export interface MappingEntry {
  readonly external: string;
  readonly internal: string;
  readonly fidelity: Exclude<Fidelity, 'unsupported'>;
  readonly note?: string;
}

export interface UnsupportedFeature {
  readonly external: string;
  readonly reason: string;
  /** What the user loses if they proceed (for partial imports). */
  readonly loss?: string;
}

export type ImportDiagnostic = Diagnostic;

export interface CompatibilityReport {
  readonly format: ImportFormat;
  readonly provenance: string;
  readonly mapped: readonly MappingEntry[];
  readonly unsupported: readonly UnsupportedFeature[];
  /** Semantic differences a user must know even for mapped items. */
  readonly semanticNotes: readonly string[];
  readonly diagnostics: readonly ImportDiagnostic[];
}

export type ImportStatus = 'complete' | 'partial' | 'rejected';

export interface ImportResult<T> {
  readonly status: ImportStatus;
  readonly value: T | null;
  readonly report: CompatibilityReport;
}

/** Derives the status from the report; callers cannot claim 'complete' with losses present. */
export function importStatus(report: CompatibilityReport, allowPartial: boolean): ImportStatus {
  if (hasErrors(report.diagnostics)) return 'rejected';
  const lossy = report.unsupported.length > 0 || report.mapped.some((m) => m.fidelity === 'approximate');
  if (!lossy) return 'complete';
  return allowPartial ? 'partial' : 'rejected';
}

export function makeResult<T>(report: CompatibilityReport, value: NoInfer<T> | null, allowPartial: boolean): ImportResult<T> {
  const status = importStatus(report, allowPartial);
  return { status, value: status === 'rejected' ? null : value, report };
}
