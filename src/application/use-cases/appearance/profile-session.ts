/**
 * Use cases for chart profiles: preview → apply (atomic) → undo, export.
 * The session owns the "currently applied" profile and a bounded undo stack; the chart is reached
 * only through ProfileTargetPort.
 */
import type { Diagnostic } from '../../../domain/shared';
import { diag } from '../../../domain/shared';
import type { ChartProfile, ProfileChange, ProfileValidationResult, ValidationOptions } from '../../../domain/appearance';
import { THEME_COLOR_KEYS, defaultProfile, diffProfiles, exportProfile, parseProfileText, validateProfile } from '../../../domain/appearance';
import type { ProfileTargetPort, TargetCapabilities } from './ports';

export interface TargetGap {
  readonly path: string;
  readonly severity: 'warning' | 'info';
  readonly message: string;
}

export interface ProfilePreview {
  /** Session revision this preview was computed against; apply() refuses stale previews. */
  readonly baseRevision: number;
  readonly candidate: ChartProfile | null;
  readonly validation: ProfileValidationResult;
  readonly changes: readonly ProfileChange[];
  readonly targetGaps: readonly TargetGap[];
  readonly canApply: boolean;
}

export type ApplyOutcome =
  | { readonly ok: true; readonly profile: ChartProfile; readonly revision: number }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly rolledBack: boolean; readonly diagnostics: readonly Diagnostic[] };

/** Compares a valid profile with what the target can render. Pure. */
export function targetGaps(profile: ChartProfile, caps: TargetCapabilities): TargetGap[] {
  const gaps: TargetGap[] = [];
  const w = (path: string, message: string) => gaps.push({ path, severity: 'warning', message: `${caps.name}: ${message}` });
  const i = (path: string, message: string) => gaps.push({ path, severity: 'info', message: `${caps.name}: ${message}` });
  if (!caps.themeModes.includes(profile.theme.mode)) w('$.theme.mode', `theme mode "${profile.theme.mode}" not available`);
  const ignoredColors = THEME_COLOR_KEYS.filter((k) => !caps.themeColors.includes(k));
  if (ignoredColors.length) i('$.theme.colors', `does not render separate colors for: ${ignoredColors.join(', ')}`);
  for (const axis of ['vertical', 'horizontal'] as const) {
    const g = profile.theme.grid[axis];
    if (!caps.gridStyles.includes(g.style)) w(`$.theme.grid.${axis}.style`, `grid style "${g.style}" not supported`);
    if (!g.visible && !caps.gridVisibility) w(`$.theme.grid.${axis}.visible`, 'grid lines cannot be hidden');
  }
  if (!caps.chartTypes.includes(profile.chart.type)) w('$.chart.type', `chart type "${profile.chart.type}" not supported (available: ${caps.chartTypes.join(', ')})`);
  if (!caps.candleStyleToggles && (!profile.chart.candleStyle.showWicks || !profile.chart.candleStyle.showBorders)) w('$.chart.candleStyle', 'wick/border toggles not supported');
  if (!caps.priceScaleModes.includes(profile.priceScale.mode)) w('$.priceScale.mode', `price scale mode "${profile.priceScale.mode}" not supported`);
  if (!caps.priceScalePositions.includes(profile.priceScale.position)) w('$.priceScale.position', `price scale position "${profile.priceScale.position}" not supported`);
  const ts = (['rightOffsetBars', 'barSpacingPx', 'showSeconds', 'hourCycle'] as const).filter((k) => !caps.timeScale.includes(k));
  if (ts.length) i('$.timeScale', `time scale preferences not applied: ${ts.join(', ')}`);
  const layers = (Object.keys(profile.layers) as (keyof ChartProfile['layers'])[]).filter((k) => !caps.layers.includes(k));
  if (layers.length) i('$.layers', `layer visibility cannot be changed at runtime for: ${layers.join(', ')}`);
  profile.indicators.forEach((ind, n) => {
    if (!caps.indicatorKinds.includes(ind.spec.params.kind)) w(`$.indicators[${n}]`, `cannot display ${ind.spec.params.kind} indicators yet`);
  });
  return gaps;
}

export class ProfileSession {
  private readonly target: ProfileTargetPort;
  private readonly historyLimit: number;
  private applied: ChartProfile;
  private history: ChartProfile[] = [];
  private rev = 0;

  private constructor(target: ProfileTargetPort, initial: ChartProfile, historyLimit: number) {
    this.target = target;
    this.applied = initial;
    this.historyLimit = historyLimit;
  }

  /** Creates a session and applies the initial profile to the target. */
  static create(target: ProfileTargetPort, initial: ChartProfile = defaultProfile(), options: { historyLimit?: number } = {}): ProfileSession {
    target.apply(initial);
    return new ProfileSession(target, initial, Math.max(1, options.historyLimit ?? 20));
  }

  current(): ChartProfile {
    return this.applied;
  }

  revision(): number {
    return this.rev;
  }

  canUndo(): boolean {
    return this.history.length > 0;
  }

  /** Validate + diff + target gaps. No side effects. Accepts text (file/clipboard) or a parsed value. */
  preview(input: string | unknown, options: ValidationOptions = {}): ProfilePreview {
    const validation = typeof input === 'string' ? parseProfileText(input, options) : validateProfile(input, options);
    const candidate = validation.profile;
    return {
      baseRevision: this.rev,
      candidate,
      validation,
      changes: candidate ? diffProfiles(this.applied, candidate) : [],
      targetGaps: candidate ? targetGaps(candidate, this.target.capabilities()) : [],
      canApply: validation.ok && candidate !== null,
    };
  }

  /** Atomic apply of a previewed profile. Either the whole profile becomes current or nothing changes. */
  apply(preview: ProfilePreview): ApplyOutcome {
    if (!preview.canApply || preview.candidate === null) {
      return { ok: false, code: 'INVALID_PROFILE', message: 'the previewed profile has errors', rolledBack: false, diagnostics: preview.validation.diagnostics };
    }
    if (preview.baseRevision !== this.rev) {
      return { ok: false, code: 'STALE_PREVIEW', message: 'the profile changed after this preview; preview again', rolledBack: false, diagnostics: [] };
    }
    const next: ChartProfile = {
      ...preview.candidate,
      version: { ...preview.candidate.version, revision: Math.max(this.applied.version.revision, preview.candidate.version.revision) + 1 },
    };
    return this.commit(next, true);
  }

  undo(): ApplyOutcome {
    const prev = this.history[this.history.length - 1];
    if (prev === undefined) return { ok: false, code: 'NOTHING_TO_UNDO', message: 'no earlier profile', rolledBack: false, diagnostics: [] };
    const r = this.commit(prev, false);
    if (r.ok) this.history.pop();
    return r;
  }

  export(): string {
    return exportProfile(this.applied);
  }

  private commit(next: ChartProfile, pushHistory: boolean): ApplyOutcome {
    const previous = this.applied;
    try {
      this.target.apply(next);
    } catch (e) {
      let rolledBack = false;
      try {
        this.target.apply(previous);
        rolledBack = true;
      } catch {
        rolledBack = false;
      }
      const message = e instanceof Error ? e.message : String(e);
      return { ok: false, code: 'TARGET_FAILED', message: `target rejected the profile: ${message}`, rolledBack, diagnostics: [diag('error', 'TARGET_FAILED', message)] };
    }
    if (pushHistory) {
      this.history.push(previous);
      if (this.history.length > this.historyLimit) this.history.shift();
    }
    this.applied = next;
    this.rev++;
    return { ok: true, profile: next, revision: this.rev };
  }
}
