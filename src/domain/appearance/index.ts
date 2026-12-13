/** Public contract of the Chart Profiles context. */
export * from './model';
export * from './validate';
export * from './diff';
export type { MigrationOutcome } from './migrate';

import type { ChartProfile } from './model';
import { PROFILE_FORMAT, PROFILE_SCHEMA_VERSION } from './model';

/**
 * Canonical JSON export. Field order is fixed by construction (validator builds objects in schema
 * order), so export(parse(export(p))) is byte-identical. Contains only appearance + specs.
 */
export function exportProfile(profile: ChartProfile): string {
  const { version, format: _f, ...rest } = profile;
  const doc = { format: PROFILE_FORMAT, schemaVersion: PROFILE_SCHEMA_VERSION, revision: version.revision, ...rest };
  return JSON.stringify(doc, null, 2) + '\n';
}
