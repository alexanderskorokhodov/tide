/**
 * Widget component: "historical reactions" — several events of one type overlaid on a common
 * axis of trading sessions around the reaction, with a table of the same numbers and the story
 * of each event.
 *
 * Owns its DOM, chart canvas, events and rebuild rule:
 * - content is rebuilt only when its signature changes (lazy model);
 * - hovering / arrow keys move the highlighted session WITHOUT rebuilding: the chart is redrawn
 *   and the table column classes are toggled (no layout churn, no dropped frames);
 * - reader state (whether "What happened" is open) survives rebuilds.
 * It knows nothing about TideChart: data comes in as a model, intent goes out through handlers.
 */
import type { MarketEvent } from '../../core/types';
import type { Trajectory } from '../../core/events';
import type { MetricsResult } from '../../core/eventEngine';
import type { ThemeColors } from '../../render/theme';
import type { Formatters } from '../../view/model';
import type { ResourceTracker } from '../resources';
import type { Translate } from '../i18n';
import type { EventStory } from '../eventStory';
import { drawEventChart, eventGeom, type EventSeries } from '../../render/eventChart';
import { dateKey } from '../../core/time';
import { h, add, clear, setText } from '../../ui/dom';

export interface EventCompareRow {
  ev: MarketEvent;
  tr: Trajectory;
  story: EventStory;
  metrics: MetricsResult;
  style: { color: string; dash: number[]; marker: EventSeries['marker'] };
  /** The event the comparison was opened for (cannot be removed). */
  focus: boolean;
}

export interface EventCompareModel {
  symbol: string;
  type: MarketEvent['type'];
  rows: EventCompareRow[];
  /** Earlier events of the same type that can be added. */
  candidates: { id: string; label: string; disabled: boolean }[];
  canAdd: boolean;
  window: { pre: number; post: number };
  bench: string | null;
  dailyLoaded: boolean;
  volWindow: number;
  fmt: Formatters;
}

export interface EventCompareView {
  theme: ThemeColors;
  dpr: number;
}

export interface EventCompareHandlers {
  close(): void;
  remove(id: string): void;
  jump(id: string): void;
  add(id: string): void;
  setWindow(w: { pre: number; post: number }): void;
  /** The highlighted session changed (k relative to the reaction). */
  hover?(k: number): void;
}

const PRE = [-10, -5, -3, -2, -1];
const POST = [1, 3, 5, 10, 15, 20];

export class EventComparePanel {
  readonly canvas: HTMLCanvasElement;
  readonly canvasWrap: HTMLElement;
  private sig = '';
  private model: EventCompareModel | null = null;
  private view: EventCompareView | null = null;
  private series: EventSeries[] = [];
  private k = 0;
  private storiesOpen: boolean | null = null;
  private rangeNote: HTMLElement | null = null;

  constructor(
    readonly root: HTMLElement,
    private readonly t: Translate,
    private readonly on: EventCompareHandlers,
    res: ResourceTracker,
  ) {
    this.canvas = h('canvas', { class: 'tide-ec-canvas', 'aria-hidden': 'true' });
    this.canvasWrap = h('div', { class: 'tide-ec-canvas-wrap', tabindex: '0', 'aria-label': t('ui.ecCanvas') }, this.canvas);
    res.listen(root, 'click', (ev: Event) => {
      const el = (ev.target as HTMLElement).closest('[data-act]') as HTMLElement | null;
      const id = el?.dataset.id ?? '';
      if (el?.dataset.act === 'close') this.on.close();
      else if (el?.dataset.act === 'remove') this.on.remove(id);
      else if (el?.dataset.act === 'jump') this.on.jump(id);
    });
    res.listen(root, 'change', (ev: Event) => {
      const s = ev.target as HTMLSelectElement;
      const w = this.model?.window ?? { pre: -1, post: 3 };
      if (s.dataset.act === 'add' && s.value) this.on.add(s.value);
      else if (s.dataset.act === 'pre') this.on.setWindow({ ...w, pre: Number(s.value) });
      else if (s.dataset.act === 'post') this.on.setWindow({ ...w, post: Number(s.value) });
    });
    const pick = (ev: PointerEvent) => {
      const r = this.canvas.getBoundingClientRect();
      const w = this.window();
      this.highlight(eventGeom(r.width, r.height, w.pre, w.post).kAt(ev.clientX - r.left));
    };
    res.listen(this.canvas, 'pointermove', pick);
    res.listen(this.canvas, 'pointerdown', pick);
    res.listen(this.canvasWrap, 'keydown', (ev: KeyboardEvent) => {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      ev.preventDefault();
      this.highlight(this.k + (ev.key === 'ArrowRight' ? 1 : -1));
    });
  }

  get hoverK(): number {
    return this.k;
  }

  /** Show or hide the panel; returns whether it is shown. */
  show(on: boolean): boolean {
    if (this.root.hidden === on) this.root.hidden = !on;
    if (!on) this.sig = '';
    return on;
  }

  focus(): void {
    this.canvasWrap.focus();
  }

  /** Reset the highlighted session (a new comparison starts at the reaction session). */
  resetHover(k = 0): void {
    this.k = k;
  }

  /** Rebuild the content if `sig` changed; always keeps the chart in step with size and theme. */
  render(sig: string, build: () => EventCompareModel, view: EventCompareView): void {
    this.view = view;
    if (sig !== this.sig) {
      const m = build();
      this.model = m;
      const w = this.window();
      this.k = Math.max(w.pre, Math.min(w.post, this.k));
      this.series = m.rows
        .filter((r) => r.tr.ok)
        .map((r) => ({ id: r.ev.id, label: r.ev.label ?? r.ev.date, points: r.tr.ok ? r.tr.points : [], ...r.style }));
      const prev = this.root.querySelector('details.tide-ec-stories') as HTMLDetailsElement | null;
      if (prev) this.storiesOpen = prev.open;
      clear(this.root);
      add(this.root, ...this.build(m));
      this.sig = sig;
    }
    this.draw();
  }

  /** Redraw the chart only (resize, theme, hover). */
  draw(): void {
    if (this.root.hidden || !this.view || !this.model) return;
    const w = this.canvasWrap.clientWidth;
    if (w <= 0) return;
    const hgt = Math.max(160, Math.min(320, Math.round(w * 0.45)));
    const win = this.window();
    drawEventChart(this.canvas, w, hgt, this.view.dpr, this.view.theme, this.model.fmt, this.series, win.pre, win.post, this.k, (k) => this.t('canvas.session', { k }));
  }

  private window(): { pre: number; post: number } {
    const w = this.model?.window ?? { pre: -1, post: 3 };
    return { pre: Math.min(-1, w.pre), post: w.post };
  }

  /** Move the highlighted session: chart redraw + class toggles, no DOM rebuild. */
  private highlight(k: number): void {
    const w = this.window();
    const kk = Math.max(w.pre, Math.min(w.post, k));
    if (kk === this.k) return;
    this.k = kk;
    for (const el of this.root.querySelectorAll<HTMLElement>('[data-k]')) el.classList.toggle('tide-hl', Number(el.dataset.k) === kk);
    if (this.rangeNote && this.model) setText(this.rangeNote, this.rangeText(this.model));
    this.draw();
    this.on.hover?.(kk);
  }

  private rangeText(m: EventCompareModel): string {
    const at = m.rows
      .map((r) => (r.tr.ok ? (r.tr.points.find((p) => p.k === this.k)?.pct ?? null) : null))
      .filter((v): v is number => v !== null);
    return at.length ? this.t('ec.range', { k: `${this.k > 0 ? '+' : ''}${this.k}`, min: m.fmt.pct(Math.min(...at)), max: m.fmt.pct(Math.max(...at)) }) : '';
  }

  private build(m: EventCompareModel): (HTMLElement | null)[] {
    const { t } = this;
    const fmt = m.fmt;
    const na = t('common.na');
    const win = this.window();
    const ks = Array.from({ length: win.post - win.pre + 1 }, (_, i) => win.pre + i);
    const okRows = m.rows.filter((r) => r.tr.ok);
    const isEarnings = m.type === 'earnings';
    const sel = (act: 'pre' | 'post', values: number[], cur: number): HTMLSelectElement => {
      const s = h('select', { class: 'tide-select', 'data-act': act, 'aria-label': t(act === 'pre' ? 'ec.windowStart' : 'ec.windowEnd') });
      for (const v of values) s.append(h('option', { value: v, selected: v === cur }, v > 0 ? `+${v}` : `${v}`));
      return s;
    };
    const tone = (v: number | null | undefined) => (v == null ? '' : v > 0 ? 'tide-chg up' : v < 0 ? 'tide-chg down' : '');
    const metricCells = (mr: MetricsResult): HTMLElement[] => {
      const x = mr.ok ? mr.m : null;
      return [
        h('td', { class: `tide-num ${tone(x?.ar0)}` }, x?.ar0 != null ? fmt.pp(x.ar0) : na),
        h('td', { class: 'tide-num' }, x?.z != null ? `${x.z > 0 ? '+' : x.z < 0 ? '−' : ''}${fmt.price(Math.abs(x.z), 1)}σ` : na),
      ];
    };
    const epsCell = (st: EventStory): HTMLElement => {
      const s = st.surprise;
      if (!s) return h('td', { class: 'tide-muted' }, st.figures.length ? st.figures.map((x) => x.value).join(' / ') : na);
      const cls = s.verdict === 'beat' ? 'up' : s.verdict === 'miss' ? 'down' : '';
      return h('td', { class: 'tide-num' }, `${st.figures[0].value} / ${st.figures[1].value} `, h('span', { class: `tide-chg ${cls}` }, st.figures[2].value));
    };
    this.rangeNote = h('span', {}, this.rangeText(m));
    return [
      h(
        'div',
        { class: 'tide-ec-head' },
        h('strong', {}, t('ec.title', { type: t(`typeLower.${m.type}`), symbol: m.symbol })),
        h('button', { class: 'tide-btn tide-small', type: 'button', 'data-act': 'close' }, t('ec.back')),
      ),
      h(
        'div',
        { class: 'tide-ec-controls' },
        h('label', {}, t('ec.windowFrom'), sel('pre', PRE, win.pre), t('ec.windowTo'), sel('post', POST, win.post), t('ec.windowSessions')),
        m.canAdd && m.candidates.length
          ? h(
              'label',
              {},
              t('ec.add'),
              h(
                'select',
                { class: 'tide-select', 'data-act': 'add' },
                h('option', { value: '' }, t('ec.addPlaceholder')),
                ...m.candidates.map((c) => h('option', { value: c.id, disabled: c.disabled }, `${c.label}${c.disabled ? t('ec.excluded') : ''}`)),
              ),
            )
          : null,
      ),
      h(
        'ul',
        { class: 'tide-chips' },
        ...m.rows.map((r) =>
          h(
            'li',
            { class: 'tide-chip' },
            h('span', { class: 'tide-swatch', 'data-shape': r.style.marker, 'data-dash': r.style.dash.length ? '1' : '0', style: `--c:${r.style.color}`, 'aria-hidden': 'true' }),
            h('span', {}, r.story.short),
            r.tr.ok
              ? h('span', { class: 'tide-muted' }, t('ec.chipBase', { base: fmt.dateShort(r.tr.baseDay), react: fmt.dateShort(r.tr.reactDay) }))
              : h('span', { class: 'tide-warn-text' }, ` · ${m.dailyLoaded ? r.tr.detail : t('ec.dailyNotLoaded')}`),
            r.tr.ok && r.tr.missing ? h('span', { class: 'tide-warn-text' }, t('ec.missing', { n: r.tr.missing })) : null,
            r.tr.ok && r.tr.incomplete ? h('span', { class: 'tide-muted' }, t('ec.incomplete')) : null,
            h('button', { class: 'tide-link', type: 'button', 'data-act': 'jump', 'data-id': r.ev.id }, t('ec.onChart')),
            r.focus ? null : h('button', { class: 'tide-x', type: 'button', 'data-act': 'remove', 'data-id': r.ev.id, 'aria-label': t('ec.remove', { date: r.ev.date }) }, '×'),
          ),
        ),
      ),
      this.canvasWrap,
      h(
        'table',
        { class: 'tide-ec-table' },
        h('caption', { class: 'tide-sr-cap' }, t('ec.caption')),
        h(
          'thead',
          {},
          h(
            'tr',
            {},
            h('th', { scope: 'col' }, t('ec.colEvent')),
            isEarnings ? h('th', { scope: 'col' }, t('ec.colEps')) : null,
            h('th', { scope: 'col' }, t('ec.colAr', { bench: m.bench ?? '' })),
            h('th', { scope: 'col' }, 'z'),
            ...ks.map((k) => h('th', { scope: 'col', 'data-k': k, class: k === this.k ? 'tide-hl' : '' }, k > 0 ? `+${k}` : `${k}`)),
          ),
        ),
        h(
          'tbody',
          {},
          ...okRows.map((r) =>
            h(
              'tr',
              {},
              h('th', { scope: 'row' }, fmt.date(dateKey(r.ev.date))),
              isEarnings ? epsCell(r.story) : null,
              ...metricCells(r.metrics),
              ...(r.tr.ok ? r.tr.points : []).map((p) =>
                h(
                  'td',
                  { 'data-k': p.k, class: `tide-num ${p.k === this.k ? 'tide-hl' : ''}`, title: `${fmt.date(p.day)}${p.close !== null ? ` · close ${fmt.price(p.close, 2)}` : ''}` },
                  p.pct !== null ? fmt.pct(p.pct) : p.future ? '…' : na,
                ),
              ),
            ),
          ),
        ),
      ),
      h('p', { class: 'tide-muted tide-small-text' }, t('ec.n', { n: okRows.length }), this.rangeNote, t('ec.axisNote')),
      h(
        'details',
        { class: 'tide-ec-stories', open: this.storiesOpen ?? m.rows.length <= 3 },
        h('summary', {}, t('ec.stories')),
        ...m.rows.map((r) =>
          h(
            'section',
            { class: 'tide-ec-story' },
            h('strong', {}, r.story.when),
            r.story.what ? h('p', { class: 'tide-story' }, h('span', { class: 'tide-story-k' }, t('card.what')), r.story.what) : null,
            r.story.reaction ? h('p', { class: 'tide-story' }, h('span', { class: 'tide-story-k' }, t('card.reaction')), r.story.reaction) : null,
            r.story.after ? h('p', { class: 'tide-story' }, r.story.after) : null,
          ),
        ),
        h('p', { class: 'tide-muted tide-small-text' }, t('ec.arNote', { bench: m.bench ?? '', n: m.volWindow })),
      ),
    ];
  }
}
