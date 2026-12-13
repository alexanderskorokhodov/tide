/**
 * Studies controller (composition layer): keeps one streaming IndicatorComputation per configured
 * indicator in step with the widget's primary series, and projects results onto bar indices for the
 * renderer (render/studies.ts). Same role as SignalController for signals.
 *
 * Sync rule (cheap and always correct): the confirmed part of the series is diffed against what each
 * computation last consumed.
 *   - only new bars at the end            → appendBar (O(1) each)
 *   - only the last confirmed bar changed  → replaceBar (O(1))
 *   - anything else (prepend, history repair, other symbol/interval) → load (O(n), ~ms for 10k bars)
 * A trailing provisional bar is the forming bar: updateFormingBar, never committed.
 */
import type { Bar } from '../core/shared';
import type { IndicatorConfiguration, LineStyle } from '../domain/appearance';
import { INDICATOR_CATALOG, IndicatorComputation, type IndicatorResult, type IndicatorSpec, type OhlcBar } from '../domain/indicators';
import type { StudiesFrame, StudyLine, StudyOverlay, StudyPane } from '../render/studies';

/** Default line colours when a configuration does not set one (distinct from up/down). */
const PALETTE = ['#2962ff', '#f59e0b', '#9c27b0', '#00897b', '#e91e63', '#6d4c41', '#00acc1', '#7cb342'];
const SECONDARY: Record<string, string> = { signal: '#f59e0b', histogram: '#9e9e9e', upper: '', lower: '' };

/** Short user-facing label: "EMA 20", "MACD 12 26 9", "BB 20 2". Source shown only if not close. */
export function studyLabel(spec: IndicatorSpec): string {
  const p = spec.params;
  const src = spec.source === 'close' ? '' : ` ${spec.source}`;
  switch (p.kind) {
    case 'SMA':
    case 'EMA':
    case 'RSI':
      return `${p.kind} ${p.period}${src}`;
    case 'MACD':
      return `MACD ${p.fast} ${p.slow} ${p.signal}${src}`;
    case 'BB':
      return `BB ${p.period} ${p.multiplier}${src}`;
  }
}

const dashOf = (s: LineStyle): number[] => (s === 'dashed' ? [6, 4] : s === 'dotted' ? [2, 3] : []);

interface Entry {
  config: IndicatorConfiguration;
  specKey: string;
  comp: IndicatorComputation;
  seriesKey: string | null;
  /** Confirmed bars last consumed (plain copies, so in-place mutation upstream is still detected). */
  known: OhlcBar[];
  /** Forming bar last evaluated (null = none). */
  forming: OhlcBar | null;
  result: IndicatorResult | null;
  color: string;
}

const sameBar = (a: OhlcBar, b: Bar): boolean => a.t === b.t && a.o === b.o && a.h === b.h && a.l === b.l && a.c === b.c;
const copy = (b: Bar): OhlcBar => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c });

export class StudiesController {
  private entries: Entry[] = [];
  private enabled = true;

  /** Replace the configured indicators. Unchanged specs keep their computation (no recompute). */
  setConfigurations(configs: readonly IndicatorConfiguration[], enabled = true): void {
    this.enabled = enabled;
    const old = new Map(this.entries.map((e) => [e.config.id, e]));
    this.entries = configs.map((config, k) => {
      const specKey = JSON.stringify(config.spec);
      const prev = old.get(config.id);
      const color = config.style.colors[INDICATOR_CATALOG[config.spec.params.kind].outputs[0]!.id] ?? PALETTE[k % PALETTE.length]!;
      if (prev && prev.specKey === specKey) return { ...prev, config, color };
      return { config, specKey, comp: new IndicatorComputation(config.spec, { checkpointInterval: 256 }), seriesKey: null, known: [], forming: null, result: null, color };
    });
  }

  configurations(): readonly IndicatorConfiguration[] {
    return this.entries.map((e) => e.config);
  }

  private visible(): Entry[] {
    return this.enabled ? this.entries.filter((e) => e.config.visible) : [];
  }

  /** Number of sub-panes the layout must reserve. */
  paneCount(): number {
    return this.visible().filter((e) => INDICATOR_CATALOG[e.config.spec.params.kind].placement === 'separate').length;
  }

  /** Bring every visible computation in step with `bars` (series identity = `seriesKey`). */
  sync(bars: readonly Bar[], seriesKey: string): void {
    const last = bars[bars.length - 1];
    const forming = last && last.provisional ? last : null;
    const n = forming ? bars.length - 1 : bars.length;
    for (const e of this.visible()) {
      let changed = false;
      if (e.seriesKey !== seriesKey) {
        e.comp.load(bars.slice(0, n).map(copy));
        e.known = bars.slice(0, n).map(copy);
        e.seriesKey = seriesKey;
        changed = true;
      } else {
        const k = e.known;
        const m = Math.min(n, k.length);
        let i = 0;
        while (i < m && sameBar(k[i]!, bars[i]!)) i++;
        if (i === k.length && n > k.length) {
          for (let j = k.length; j < n; j++) e.comp.appendBar(copy(bars[j]!));
          for (let j = k.length; j < n; j++) k.push(copy(bars[j]!));
          changed = true;
        } else if (i === k.length - 1 && n === k.length) {
          e.comp.replaceBar(copy(bars[i]!));
          k[i] = copy(bars[i]!);
          changed = true;
        } else if (i < m || n !== k.length) {
          e.comp.load(bars.slice(0, n).map(copy));
          e.known = bars.slice(0, n).map(copy);
          changed = true;
        }
      }
      if (forming) {
        // Re-evaluate only when the forming bar or the confirmed state moved (a pointer move must not recompute).
        if (changed || !e.forming || !sameBar(e.forming, forming)) {
          if (e.comp.updateFormingBar(copy(forming)).ok) changed = true;
          e.forming = copy(forming);
        }
      } else if (e.forming) {
        e.comp.discardProvisional();
        e.forming = null;
        changed = true;
      }
      if (changed || !e.result) e.result = e.comp.result();
    }
  }

  /** valueAt for output `j`: confirmed values by index, the provisional value on the forming bar. */
  private valueAt(e: Entry, j: number): (i: number) => number | null {
    const r = e.result;
    if (!r) return () => null;
    const vals = r.series[j]!.values;
    const n = vals.length;
    const pid = r.series[j]!.id;
    const pv = r.provisional ? (r.provisional.values[pid] ?? null) : null;
    return (i) => (i >= 0 && i < n ? (vals[i] ?? null) : i === n && r.provisional ? pv : null);
  }

  frame(): StudiesFrame {
    const overlays: StudyOverlay[] = [];
    const panes: StudyPane[] = [];
    for (const e of this.visible()) {
      const d = INDICATOR_CATALOG[e.config.spec.params.kind];
      const st = e.config.style;
      const line = (j: number, color: string, extra: Partial<StudyLine> = {}): StudyLine => ({
        label: d.outputs[j]!.label,
        color,
        width: st.lineWidth,
        dash: dashOf(st.lineStyle),
        valueAt: this.valueAt(e, j),
        ...extra,
      });
      const colorOf = (j: number) => st.colors[d.outputs[j]!.id] ?? (j === 0 ? e.color : SECONDARY[d.outputs[j]!.id] || e.color);
      const label = studyLabel(e.config.spec);
      switch (e.config.spec.params.kind) {
        case 'SMA':
        case 'EMA':
          overlays.push({ id: e.config.id, label, lines: [line(0, colorOf(0))] });
          break;
        case 'BB':
          overlays.push({
            id: e.config.id,
            label,
            lines: [line(0, colorOf(0), { dash: [4, 3], width: 1 }), line(1, colorOf(1)), line(2, colorOf(2))],
            band: { upper: 1, lower: 2, color: colorOf(1) },
          });
          break;
        case 'RSI':
          panes.push({ id: e.config.id, label, range: { min: 0, max: 100 }, levels: [30, 70], lines: [line(0, colorOf(0))] });
          break;
        case 'MACD':
          panes.push({
            id: e.config.id,
            label,
            includeZero: true,
            lines: [line(2, colorOf(2), { style: 'histogram' }), line(0, colorOf(0)), line(1, colorOf(1))],
          });
          break;
      }
    }
    return { overlays, panes, decimals: 2 };
  }

  /** Widen a price range so visible overlay values (BB bands, MAs) are not clipped. */
  widen(range: { min: number; max: number }, lo: number, hi: number): { min: number; max: number } {
    let { min, max } = range;
    for (const o of this.frame().overlays) {
      for (const l of o.lines) {
        for (let i = Math.max(0, lo); i <= hi; i++) {
          const v = l.valueAt(i);
          if (v === null || !Number.isFinite(v)) continue;
          if (v < min) min = v;
          if (v > max) max = v;
        }
      }
    }
    return { min, max };
  }

  /** Values on one bar for the legend: [{ label, color, text }]. */
  legend(index: number, decimals: number): { label: string; color: string; text: string }[] {
    const out: { label: string; color: string; text: string }[] = [];
    for (const e of this.visible()) {
      const d = INDICATOR_CATALOG[e.config.spec.params.kind];
      const parts: string[] = [];
      d.outputs.forEach((_, j) => {
        const v = this.valueAt(e, j)(index);
        parts.push(v === null ? '—' : v.toFixed(d.placement === 'separate' ? 2 : decimals));
      });
      out.push({ label: studyLabel(e.config.spec), color: e.color, text: parts.join(' / ') });
    }
    return out;
  }
}
