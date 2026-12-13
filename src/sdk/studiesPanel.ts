/**
 * Indicators & appearance settings of the widget (composition layer, DOM).
 *
 * One owner for everything the user can import or tune about the chart's look:
 *  - indicators (SMA, EMA, RSI, MACD, Bollinger Bands): add, tune, hide, recolour, remove;
 *  - Pine Script import (restricted subset, parsed — never executed) → indicators;
 *  - appearance profile: export / import (Tide profile JSON or TradingView Advanced Charts
 *    `overrides`), preview with the list of changes and losses, atomic apply, undo, reset.
 *
 * Every change goes through the application ProfileSession (validated, atomic, undoable). The
 * profile is persisted next to the widget snapshot under `<persistence key>:look` and re-validated
 * on restore (stored text is untrusted input). Colours write `--tide-*` custom properties on the
 * root only while the profile's mode is the effective theme; with Tide's own colours nothing is
 * written, so the stylesheet theme stays in charge.
 */
import { ProfileSession, type ProfilePreview, type ProfileTargetPort, type TargetGap } from '../application/use-cases/appearance';
import { importPineScript } from '../adapters/import-pine';
import { importTradingViewOverrides } from '../adapters/import-tv';
import type { KeyValueStorage } from '../data/source';
import {
  LIMITS,
  defaultProfile,
  defaultThemeColors,
  exportProfile,
  parseColor,
  parseProfileText,
  type ChartProfile,
  type IndicatorConfiguration,
  type ThemeColors,
  type ThemeMode,
} from '../domain/appearance';
import { INDICATOR_CATALOG, INDICATOR_KINDS, PRICE_SOURCES, parseSpec, type IndicatorKind, type IndicatorSpec } from '../domain/indicators';
import { h } from '../ui/dom';
import { TIDE_TOKEN_MAP, profileToTideCssVariables, tideHostCapabilities } from './appearanceTarget';
import type { Translate } from './i18n';
import { StudiesController, studyLabel } from './studies';

export interface StudiesHost {
  readonly t: Translate;
  readonly root: HTMLElement;
  readonly storage: KeyValueStorage | null;
  /** Storage key of the widget snapshot; the profile is kept under `${key}:look`. Null = memory only. */
  readonly storageKey: string | null;
  chartType(): 'candles' | 'line';
  setChartType(t: 'candles' | 'line'): void;
  setTheme(mode: ThemeMode): void;
  /** Re-read theme tokens; the host calls syncColors() first. */
  refreshTheme(): void;
  /** True while the chart shows % from the base (price overlays are hidden then). */
  percentMode(): boolean;
  /** Something visible changed: recompute layout, redraw indicators. */
  changed(): void;
  /** Re-render the open popover (after structural changes). */
  rerender(): void;
}

const PALETTE = ['#2962ff', '#f59e0b', '#9c27b0', '#00897b', '#e91e63', '#6d4c41', '#00acc1', '#7cb342'];
const PARAM_KEYS: Record<IndicatorKind, readonly string[]> = {
  SMA: ['period'],
  EMA: ['period'],
  RSI: ['period'],
  MACD: ['fast', 'slow', 'signal'],
  BB: ['period', 'multiplier'],
};

type Notice = { tone: 'ok' | 'warn' | 'err'; lines: string[] } | null;

export class StudiesPanel {
  readonly controller = new StudiesController();
  private session: ProfileSession | null = null;
  /** Profile currently applied to the widget (also before the session exists). */
  private applied: ChartProfile | null = null;
  private baseCache = new Map<ThemeMode, ThemeColors>();
  private writtenVars: string[] = [];
  private ready = false;

  // ---- transient UI state (kept across popover re-renders)
  private expanded: string | null = null;
  private pineOpen = false;
  private pineText = '';
  private pineNotice: Notice = null;
  private indNotice: Notice = null;
  private lookOpen = false;
  private lookText = '';
  private lookPreview: { preview: ProfilePreview; partial: string[] } | null = null;
  private lookNotice: Notice = null;

  constructor(private readonly host: StudiesHost) {
    const stored = this.loadStored();
    if (stored) {
      this.applied = stored;
      this.controller.setConfigurations(stored.indicators, stored.layers.indicators);
    }
  }

  /** Called once the widget is mounted (stylesheet applied): from now on profile changes may switch theme/chart type. */
  start(): void {
    this.ready = true;
    // A restored profile with its own colours brings its theme back (the widget does not persist the theme).
    const p = this.applied;
    if (p && this.hasCustomColors(p) && p.theme.mode !== this.effectiveMode()) this.host.setTheme(p.theme.mode);
  }

  // =================================================================== theme colours
  private effectiveMode(): ThemeMode {
    const t = this.host.root.dataset.theme;
    if (t === 'light' || t === 'dark') return t;
    return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  /** Tide's own colours for a mode, read from the stylesheet through a hidden probe element. */
  private baseColors(mode: ThemeMode): ThemeColors {
    const cached = this.baseCache.get(mode);
    if (cached) return cached;
    const fallback = defaultThemeColors(mode);
    const probe = document.createElement('div');
    probe.className = 'tide';
    probe.dataset.theme = mode;
    probe.style.display = 'none';
    (this.host.root.parentElement ?? document.body).append(probe);
    const cs = getComputedStyle(probe);
    const read = (token: string, fb: string) => parseColor(cs.getPropertyValue(token).trim()) ?? fb;
    const c: Record<string, string> = { ...fallback };
    for (const [key, tokens] of Object.entries(TIDE_TOKEN_MAP) as [keyof ThemeColors, readonly string[]][]) c[key] = read(tokens[0]!, fallback[key]);
    probe.remove();
    c.wickUp = c.borderUp = c.candleUp!;
    c.wickDown = c.borderDown = c.candleDown!;
    c.line = c.accent!;
    const colors = c as unknown as ThemeColors;
    if (cs.getPropertyValue('--tide-surface').trim()) this.baseCache.set(mode, colors);
    return colors;
  }

  private hasCustomColors(p: ChartProfile): boolean {
    const base = this.baseColors(p.theme.mode);
    return (Object.keys(TIDE_TOKEN_MAP) as (keyof ThemeColors)[]).some((k) => p.theme.colors[k] !== base[k]);
  }

  /** Write or remove the profile's CSS variables for the effective theme. Call before reading the theme. */
  syncColors(): void {
    const p = this.applied;
    const want = p && p.theme.mode === this.effectiveMode() && this.hasCustomColors(p) ? profileToTideCssVariables(p) : null;
    for (const v of this.writtenVars) this.host.root.style.removeProperty(v);
    this.writtenVars = [];
    if (!want) return;
    for (const [k, v] of Object.entries(want)) {
      this.host.root.style.setProperty(k, v);
      this.writtenVars.push(k);
    }
  }

  // =================================================================== profile session
  private baseProfile(): ChartProfile {
    const mode = this.effectiveMode();
    const p = defaultProfile(mode, 'Tide');
    return { ...p, theme: { ...p.theme, colors: this.baseColors(mode) }, chart: { ...p.chart, type: this.host.chartType() } };
  }

  private target(): ProfileTargetPort {
    const caps = tideHostCapabilities({ writeCssVariables: () => undefined, setChartType: () => undefined, setIndicators: () => undefined });
    return {
      capabilities: () => caps,
      apply: (profile) => {
        const prev = this.applied;
        this.applied = profile;
        this.controller.setConfigurations(profile.indicators, profile.layers.indicators);
        if (this.ready && prev) {
          const t = profile.chart.type;
          if (t !== prev.chart.type && (t === 'candles' || t === 'line') && t !== this.host.chartType()) this.host.setChartType(t);
          if (this.hasCustomColors(profile) && profile.theme.mode !== this.effectiveMode()) this.host.setTheme(profile.theme.mode);
        }
        if (this.ready) this.host.refreshTheme(); // re-syncs the CSS variables (syncColors) and redraws
        this.save(profile);
        this.host.changed();
      },
    };
  }

  private ensureSession(): ProfileSession {
    if (!this.session) this.session = ProfileSession.create(this.target(), this.applied ?? this.baseProfile());
    return this.session;
  }

  /** Current profile with the live chart type (the toolbar may have changed it). */
  currentProfile(): ChartProfile {
    const p = this.ensureSession().current();
    return { ...p, chart: { ...p.chart, type: this.host.chartType() } };
  }

  exportText(): string {
    return exportProfile(this.currentProfile());
  }

  private save(p: ChartProfile): void {
    const s = this.host.storage;
    if (!s || !this.host.storageKey) return;
    const key = `${this.host.storageKey}:look`;
    try {
      const isBase = !p.indicators.length && !this.hasCustomColors(p);
      if (isBase) s.removeItem(key);
      else s.setItem(key, exportProfile(p));
    } catch {
      /* storage full or unavailable: the profile stays in memory */
    }
  }

  private loadStored(): ChartProfile | null {
    const s = this.host.storage;
    if (!s || !this.host.storageKey) return null;
    let text: string | null = null;
    try {
      text = s.getItem(`${this.host.storageKey}:look`);
    } catch {
      return null;
    }
    if (!text) return null;
    const r = parseProfileText(text);
    if (!r.ok || !r.profile) {
      this.lookNotice = { tone: 'warn', lines: [this.host.t('studies.look.restoreFailed')] };
      return null;
    }
    return r.profile;
  }

  /** Apply a change of the indicator list through the session (validated, undoable). */
  private commitIndicators(next: IndicatorConfiguration[]): boolean {
    const s = this.ensureSession();
    const cur = s.current();
    const pv = s.preview({ ...JSON.parse(exportProfile(cur)), indicators: JSON.parse(JSON.stringify(next)) });
    if (!pv.canApply) {
      this.indNotice = { tone: 'err', lines: [this.host.t('studies.invalid', { detail: pv.validation.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message).join('; ') })] };
      return false;
    }
    const r = s.apply(pv);
    if (!r.ok) {
      this.indNotice = { tone: 'err', lines: [this.host.t('studies.look.failed')] };
      return false;
    }
    this.indNotice = null;
    return true;
  }

  private indicators(): IndicatorConfiguration[] {
    return [...(this.applied?.indicators ?? [])];
  }

  private newId(kind: IndicatorKind): string {
    const used = new Set(this.indicators().map((i) => i.id));
    for (let n = 1; ; n++) {
      const id = `${kind.toLowerCase()}-${n}`;
      if (!used.has(id)) return id;
    }
  }

  private nextColor(): string {
    const used = new Set(this.indicators().flatMap((i) => Object.values(i.style.colors)));
    return PALETTE.find((c) => !used.has(c)) ?? PALETTE[this.indicators().length % PALETTE.length]!;
  }

  private makeConfig(spec: IndicatorSpec, color: string | null, lineWidth = 2): IndicatorConfiguration {
    return { id: this.newId(spec.params.kind), spec, visible: true, style: { colors: outputColors(spec.params.kind, color ?? this.nextColor()), lineWidth, lineStyle: 'solid' } };
  }

  // =================================================================== Indicators popover
  renderIndicators(p: HTMLElement): void {
    const t = this.host.t;
    const list = this.indicators();
    p.append(h('div', { class: 'tide-pop-title' }, t('studies.title')));
    if (this.host.percentMode() && list.some((i) => INDICATOR_CATALOG[i.spec.params.kind].placement === 'overlay')) {
      p.append(h('p', { class: 'tide-pop-note' }, t('studies.percentNote')));
    }
    if (!list.length) p.append(h('p', { class: 'tide-pop-note' }, t('studies.empty')));
    const ul = h('div', { class: 'tide-st-list' });
    for (const cfg of list) ul.append(this.renderItem(cfg));
    p.append(ul);
    p.append(notice(this.indNotice));

    // add
    const kind = h('select', { class: 'tide-select', 'aria-label': t('studies.addLabel') }, ...INDICATOR_KINDS.map((k) => h('option', { value: k }, t(`studies.kind.${k}`))));
    const add = h('button', { class: 'tide-btn', type: 'button' }, t('studies.add'));
    add.addEventListener('click', () => {
      const k = kind.value as IndicatorKind;
      const spec = parseSpec({ params: INDICATOR_CATALOG[k].defaults });
      if (!spec.ok) return;
      if (this.commitIndicators([...this.indicators(), this.makeConfig(spec.value, null)])) this.expanded = null;
      this.host.rerender();
    });
    p.append(h('div', { class: 'tide-row tide-st-add' }, kind, add));

    // Pine import
    const det = h('details', { class: 'tide-st-section', open: this.pineOpen });
    det.addEventListener('toggle', () => (this.pineOpen = det.open));
    const area = h('textarea', { class: 'tide-st-text', rows: 6, spellcheck: 'false', 'aria-label': t('studies.pine.title'), placeholder: '//@version=6\nindicator("EMA 20", overlay=true)\nplot(ta.ema(close, 20))' });
    area.value = this.pineText;
    area.addEventListener('input', () => (this.pineText = area.value));
    const run = h('button', { class: 'tide-btn', type: 'button' }, t('studies.pine.import'));
    run.addEventListener('click', () => {
      this.importPine(area.value);
      this.host.rerender();
    });
    det.append(h('summary', {}, t('studies.pine.title')), h('p', { class: 'tide-pop-note' }, t('studies.pine.hint')), area, h('div', { class: 'tide-row' }, run), notice(this.pineNotice));
    p.append(det);
  }

  private renderItem(cfg: IndicatorConfiguration): HTMLElement {
    const t = this.host.t;
    const name = studyLabel(cfg.spec);
    const d = INDICATOR_CATALOG[cfg.spec.params.kind];
    const out0 = d.outputs[0]!.id;
    const vis = h('input', { type: 'checkbox', checked: cfg.visible, 'aria-label': t('studies.show', { name }) });
    vis.addEventListener('change', () => this.update(cfg.id, (c) => ({ ...c, visible: vis.checked })));
    const color = h('input', { type: 'color', class: 'tide-st-color', value: (cfg.style.colors[out0] ?? '#2962ff').slice(0, 7), 'aria-label': t('studies.color', { name }) });
    color.addEventListener('change', () => this.update(cfg.id, (c) => ({ ...c, style: { ...c.style, colors: { ...c.style.colors, ...outputColors(c.spec.params.kind, color.value.toLowerCase()) } } })));
    const open = this.expanded === cfg.id;
    const label = h('button', { class: 'tide-st-name', type: 'button', 'aria-expanded': String(open), title: t('studies.edit', { name }) }, name);
    label.addEventListener('click', () => {
      this.expanded = open ? null : cfg.id;
      this.host.rerender();
    });
    const rm = h('button', { class: 'tide-btn tide-icon-btn tide-st-rm', type: 'button', 'aria-label': t('studies.remove', { name }) }, '×');
    rm.addEventListener('click', () => {
      this.commitIndicators(this.indicators().filter((c) => c.id !== cfg.id));
      this.host.rerender();
    });
    const row = h('div', { class: 'tide-st-item' }, h('div', { class: 'tide-st-row' }, vis, color, label, rm));
    if (open) row.append(this.renderParams(cfg, label));
    return row;
  }

  private renderParams(cfg: IndicatorConfiguration, label: HTMLElement): HTMLElement {
    const t = this.host.t;
    const p = cfg.spec.params as unknown as Record<string, unknown>;
    const kind = cfg.spec.params.kind;
    const inputs: Record<string, HTMLInputElement | HTMLSelectElement> = {};
    const grid = h('div', { class: 'tide-st-params' });
    for (const k of PARAM_KEYS[kind]) {
      const inp = h('input', { type: 'number', class: 'tide-st-num', value: String(p[k]), min: k === 'multiplier' ? 0.1 : 1, max: k === 'multiplier' ? 10 : 5000, step: k === 'multiplier' ? 0.1 : 1 });
      inputs[k] = inp;
      grid.append(h('label', {}, h('span', {}, t(`studies.param.${k}`)), inp));
    }
    const src = h('select', { class: 'tide-select' }, ...PRICE_SOURCES.map((s) => h('option', { value: s, selected: s === cfg.spec.source }, t(`studies.source.${s}`))));
    inputs.source = src;
    grid.append(h('label', {}, h('span', {}, t('studies.param.source')), src));
    if (kind === 'EMA' || kind === 'MACD') {
      const seed = h('select', { class: 'tide-select' }, ...(['sma', 'first'] as const).map((s) => h('option', { value: s, selected: p.seed === s }, t(`studies.seed.${s}`))));
      inputs.seed = seed;
      grid.append(h('label', {}, h('span', {}, t('studies.param.seed')), seed));
    }
    grid.addEventListener('change', () => {
      const params: Record<string, unknown> = { ...p };
      for (const k of PARAM_KEYS[kind]) params[k] = Number(inputs[k]!.value);
      if (inputs.seed) params.seed = inputs.seed.value;
      const spec = parseSpec({ params, source: inputs.source!.value, policy: cfg.spec.policy });
      if (!spec.ok) {
        this.indNotice = { tone: 'err', lines: [t('studies.invalid', { detail: spec.error.map((e) => e.message).join('; ') })] };
        this.host.rerender();
        return;
      }
      if (this.update(cfg.id, (c) => ({ ...c, spec: spec.value }))) label.textContent = studyLabel(spec.value);
    });
    return grid;
  }

  private update(id: string, fn: (c: IndicatorConfiguration) => IndicatorConfiguration): boolean {
    const ok = this.commitIndicators(this.indicators().map((c) => (c.id === id ? fn(c) : c)));
    if (!ok) this.host.rerender();
    return ok;
  }

  private importPine(text: string): void {
    const t = this.host.t;
    const r = importPineScript(text, 'user-supplied script (widget)');
    if (r.status !== 'complete' || !r.value) {
      const errs = r.report.diagnostics.filter((d) => d.severity === 'error');
      this.pineNotice = {
        tone: 'err',
        lines: [t('studies.pine.rejected'), ...errs.slice(0, 6).map((d) => (d.line ? `${t('studies.pine.at', { line: d.line })}: ${d.message}` : d.message))],
      };
      return;
    }
    const added: IndicatorConfiguration[] = [];
    const list = this.indicators();
    for (const plot of r.value.plots) {
      const cfg = this.makeConfig(plot.spec, plot.color ? plot.color.slice(0, 7) : null, Math.min(4, Math.max(1, Math.round(plot.lineWidth))));
      list.push(cfg);
      added.push(cfg);
    }
    if (!this.commitIndicators(list)) {
      this.pineNotice = this.indNotice;
      return;
    }
    const notes: string[] = [];
    if (added.some((c) => (c.spec.params.kind === 'EMA' || c.spec.params.kind === 'MACD') && c.spec.params.seed === 'first')) notes.push(t('studies.pine.note.ema'));
    if (added.some((c) => c.spec.params.kind === 'RSI' && c.spec.params.flat === 'unavailable')) notes.push(t('studies.pine.note.rsi'));
    this.pineNotice = { tone: 'ok', lines: [t('studies.pine.added', { list: added.map((c) => studyLabel(c.spec)).join(', ') }), ...notes] };
    this.pineText = '';
  }

  // =================================================================== Appearance profile (⋯ menu)
  renderLook(p: HTMLElement): void {
    const t = this.host.t;
    const s = this.ensureSession();
    p.append(h('div', { class: 'tide-pop-label' }, t('studies.look.title')));
    const btn = (label: string, run: () => void, disabled = false) => {
      const b = h('button', { class: 'tide-btn', type: 'button', disabled }, label);
      b.addEventListener('click', run);
      return b;
    };
    p.append(
      h(
        'div',
        { class: 'tide-row' },
        btn(t('studies.look.import'), () => {
          this.lookOpen = !this.lookOpen;
          this.lookPreview = null;
          this.host.rerender();
        }),
        btn(t('studies.look.export'), () => this.download()),
        btn(t('studies.look.undo'), () => {
          const r = s.undo();
          this.lookNotice = r.ok ? null : { tone: 'err', lines: [t('studies.look.failed')] };
          this.host.rerender();
        }, !s.canUndo()),
        btn(t('studies.look.reset'), () => {
          const pv = s.preview(JSON.parse(exportProfile(this.baseProfile())));
          if (pv.canApply) s.apply(pv);
          this.lookNotice = null;
          this.host.rerender();
        }),
      ),
    );
    if (this.lookOpen) p.append(this.renderImport());
    p.append(notice(this.lookNotice));
  }

  private renderImport(): HTMLElement {
    const t = this.host.t;
    const box = h('div', { class: 'tide-st-section' });
    const area = h('textarea', { class: 'tide-st-text', rows: 6, spellcheck: 'false', 'aria-label': t('studies.look.title'), placeholder: '{ "format": "tide.chart-profile", … }' });
    area.value = this.lookText;
    area.addEventListener('input', () => {
      this.lookText = area.value;
      this.lookPreview = null;
    });
    const file = h('input', { type: 'file', accept: '.json,application/json', hidden: true });
    file.addEventListener('change', () => {
      const f = file.files?.[0];
      if (!f) return;
      if (f.size > LIMITS.maxBytes) {
        this.lookNotice = { tone: 'err', lines: [t('studies.look.tooLarge')] };
        this.host.rerender();
        return;
      }
      void f.text().then((text) => {
        this.lookText = text;
        this.check(text);
        this.host.rerender();
      });
    });
    const pick = h('button', { class: 'tide-btn', type: 'button' }, t('studies.look.file'));
    pick.addEventListener('click', () => file.click());
    const check = h('button', { class: 'tide-btn', type: 'button' }, t('studies.look.check'));
    check.addEventListener('click', () => {
      this.check(area.value);
      this.host.rerender();
    });
    box.append(h('p', { class: 'tide-pop-note' }, t('studies.look.hint')), area, h('div', { class: 'tide-row' }, pick, check), file);
    const pv = this.lookPreview;
    if (pv) {
      const v = pv.preview;
      if (!v.canApply) {
        box.append(notice({ tone: 'err', lines: [t('studies.look.invalid'), ...v.validation.diagnostics.filter((d) => d.severity === 'error').slice(0, 6).map((d) => (d.path ? `${d.path}: ${d.message}` : d.message))] }));
      } else {
        const lines = [v.changes.length ? t('studies.look.changes', { n: v.changes.length }) : t('studies.look.nothing')];
        const gaps = this.visibleGaps(v.targetGaps, v.candidate!);
        const parts: Notice[] = [{ tone: 'ok', lines }];
        if (pv.partial.length) parts.push({ tone: 'warn', lines: [t('studies.look.partial'), ...pv.partial.slice(0, 8)] });
        if (gaps.length) parts.push({ tone: 'warn', lines: [t('studies.look.notShown'), ...gaps] });
        for (const n of parts) box.append(notice(n));
        const apply = h('button', { class: 'tide-btn tide-on', type: 'button', disabled: !v.changes.length }, t('studies.look.apply'));
        apply.addEventListener('click', () => {
          const r = this.ensureSession().apply(v);
          this.lookNotice = { tone: r.ok ? 'ok' : 'err', lines: [t(r.ok ? 'studies.look.applied' : 'studies.look.failed')] };
          if (r.ok) {
            this.lookOpen = false;
            this.lookText = '';
          }
          this.lookPreview = null;
          this.host.rerender();
        });
        const cancel = h('button', { class: 'tide-btn', type: 'button' }, t('studies.look.cancel'));
        cancel.addEventListener('click', () => {
          this.lookPreview = null;
          this.host.rerender();
        });
        box.append(h('div', { class: 'tide-row' }, apply, cancel));
      }
    }
    return box;
  }

  /** Validate pasted text: a Tide profile, or TradingView Advanced Charts overrides (mapped by the documented table). */
  private check(text: string): void {
    const s = this.ensureSession();
    this.lookNotice = null;
    let partial: string[] = [];
    let input: string = text;
    if (!looksLikeTideProfile(text)) {
      const r = importTradingViewOverrides(text, { provenance: 'user-supplied overrides (widget)' });
      if (r.value) {
        input = exportProfile({ ...r.value, indicators: s.current().indicators });
        partial = r.report.unsupported.map((u) => u.external);
      }
    }
    this.lookPreview = { preview: s.preview(input), partial };
  }

  private visibleGaps(gaps: readonly TargetGap[], p: ChartProfile): string[] {
    const t = this.host.t;
    const out = new Set<string>();
    const c = p.theme.colors;
    for (const g of gaps) {
      const path = g.path;
      if (path === '$.theme.colors') {
        if (c.wickUp !== c.candleUp || c.wickDown !== c.candleDown || c.borderUp !== c.candleUp || c.borderDown !== c.candleDown) out.add(t('studies.gap.colors'));
      } else if (path.startsWith('$.theme.grid')) out.add(t('studies.gap.grid'));
      else if (path === '$.chart.type') out.add(t('studies.gap.chartType'));
      else if (path === '$.chart.candleStyle') out.add(t('studies.gap.candleStyle'));
      else if (path.startsWith('$.priceScale')) out.add(t('studies.gap.priceScale'));
      else if (path === '$.timeScale') {
        const d = defaultProfile().timeScale;
        if (p.timeScale.rightOffsetBars !== d.rightOffsetBars || p.timeScale.barSpacingPx !== d.barSpacingPx) out.add(t('studies.gap.timeScale'));
      } else if (path === '$.layers') {
        if (!p.layers.grid || !p.layers.crosshair) out.add(t('studies.gap.layers'));
      } else if (g.severity === 'warning') out.add(t('studies.gap.other'));
    }
    return [...out];
  }

  private download(): void {
    const text = this.exportText();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = 'tide-profile.json';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // =================================================================== public API helpers
  /** Validate and apply profile text (Tide profile or TradingView overrides). */
  applyText(text: string): { ok: boolean; changes: number; problems: string[] } {
    this.check(text);
    const pv = this.lookPreview!.preview;
    this.lookPreview = null;
    if (!pv.canApply) return { ok: false, changes: 0, problems: pv.validation.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message) };
    const r = this.ensureSession().apply(pv);
    return r.ok ? { ok: true, changes: pv.changes.length, problems: [] } : { ok: false, changes: 0, problems: [r.message] };
  }
}

/**
 * Colours for every output of an indicator from one user colour (the validator would otherwise pick
 * palette colours for unset outputs): Bollinger Bands share one colour; MACD keeps an orange signal
 * line (its histogram is drawn in up/down colours).
 */
function outputColors(kind: IndicatorKind, color: string): Record<string, string> {
  switch (kind) {
    case 'BB':
      return { middle: color, upper: color, lower: color };
    case 'MACD':
      return { macd: color, signal: '#f59e0b', histogram: '#9e9e9e' };
    default:
      return { value: color };
  }
}

function looksLikeTideProfile(text: string): boolean {
  try {
    const v = JSON.parse(text) as unknown;
    return typeof v === 'object' && v !== null && 'format' in v;
  } catch {
    return true; // let the profile validator report the syntax error
  }
}

function notice(n: Notice): Node {
  if (!n) return document.createDocumentFragment();
  const el = h('div', { class: `tide-st-msg is-${n.tone}`, role: n.tone === 'err' ? 'alert' : 'status' });
  n.lines.forEach((line, i) => el.append(i === 0 ? h('div', { class: 'tide-st-msg-head' }, line) : h('div', {}, line)));
  return el;
}

