/**
 * Widget component: the card of one market event (what happened, reported figures, the price
 * reaction, engine formulas, similar past events, other events of the same session).
 *
 * The component owns its DOM, its click handling and its rebuild rule: the content is rebuilt
 * only when its signature changes (the model is built lazily, so an unchanged card costs nothing
 * per frame); moving the chart only repositions it. State that belongs to the reader (whether
 * "Calculation" is open) survives rebuilds. It knows nothing about TideChart: data comes in as a
 * model, user intent goes out through the handlers.
 */
import type { EventType } from '../../core/types';
import type { ResourceTracker } from '../resources';
import type { Translate } from '../i18n';
import { TYPE_LETTER, type EventStory, type FormulaLine } from '../eventStory';
import { h, add, clear } from '../../ui/dom';

export interface EventCardModel {
  id: string;
  type: EventType;
  story: EventStory;
  /** The event has a known reaction session (sparkline and "compare with past" make sense). */
  aligned: boolean;
  formulas: FormulaLine[];
  similar: { headline: string; rows: string[]; caveat: string } | null;
  /** Other visible events of the same session (all of them; the card shows the first 8). */
  sameSession: { id: string; type: EventType; label: string }[];
  /** Draws the −1…+3 sparkline into the card's canvas; absent = no daily data yet. */
  drawSpark?: (canvas: HTMLCanvasElement) => void;
}

export interface EventCardHandlers {
  close(): void;
  compare(id: string): void;
  open(id: string): void;
}

const SAME_SESSION_MAX = 8;

export class EventCard {
  private sig = '';
  private id: string | null = null;
  private calcOpen = false;

  constructor(
    readonly root: HTMLElement,
    private readonly t: Translate,
    private readonly on: EventCardHandlers,
    res: ResourceTracker,
  ) {
    res.listen(root, 'click', (ev: Event) => {
      const act = (ev.target as HTMLElement).closest('[data-act]') as HTMLElement | null;
      if (!act || !this.id) return;
      if (act.dataset.act === 'close') this.on.close();
      else if (act.dataset.act === 'compare') this.on.compare(this.id);
      else if (act.dataset.act === 'open' && act.dataset.id) this.on.open(act.dataset.id);
    });
  }

  get visible(): boolean {
    return !this.root.hidden;
  }

  hide(): void {
    if (!this.root.hidden) this.root.hidden = true;
    this.sig = '';
    this.id = null;
  }

  /** Follow the event's marker horizontally (cheap: no rebuild). */
  place(left: number, width: number): void {
    this.root.style.left = `${left}px`;
    this.root.style.width = `${width}px`;
  }

  /** Show the card; rebuild its content only if `sig` changed since the last build. */
  render(sig: string, build: () => EventCardModel): void {
    if (sig === this.sig && !this.root.hidden) return;
    const m = build();
    const calc = this.root.querySelector('details.tide-calc') as HTMLDetailsElement | null;
    if (calc && this.id === m.id) this.calcOpen = calc.open;
    else if (this.id !== m.id) this.calcOpen = false;
    this.id = m.id;
    this.root.hidden = false;
    clear(this.root);
    add(this.root, ...this.build(m));
    this.sig = sig;
  }

  private build(m: EventCardModel): (HTMLElement | null)[] {
    const { t } = this;
    const st = m.story;
    const spark = m.aligned ? h('canvas', { class: 'tide-spark', 'aria-hidden': 'true' }) : null;
    const nodes: (HTMLElement | null)[] = [
      h(
        'div',
        { class: 'tide-card-head' },
        h('div', {}, h('span', { class: 'tide-type-tag' }, t(`type.${m.type}`)), h('strong', { class: 'tide-card-title' }, st.title), h('div', { class: 'tide-muted' }, st.when)),
        h('button', { class: 'tide-x', type: 'button', 'data-act': 'close', 'aria-label': t('common.close') }, '×'),
      ),
      st.figures.length
        ? h(
            'dl',
            { class: 'tide-figures' },
            ...st.figures.map((x) => h('div', {}, h('dt', {}, x.label), h('dd', { class: `tide-num ${x.tone ? `tide-chg ${x.tone}` : ''}` }, x.value))),
          )
        : null,
      st.what ? h('p', { class: 'tide-story' }, h('span', { class: 'tide-story-k' }, t('card.what')), st.what) : null,
      st.facts.length ? h('ul', { class: 'tide-facts' }, ...st.facts.map((f) => h('li', {}, f))) : null,
      st.reaction ? h('p', { class: 'tide-story' }, h('span', { class: 'tide-story-k' }, t('card.reaction')), st.reaction) : null,
      st.after ? h('p', { class: 'tide-story' }, st.after) : null,
      spark ? h('div', { class: 'tide-spark-wrap' }, spark, h('span', { class: 'tide-muted tide-small-text' }, t('card.sparkNote'))) : null,
      m.formulas.length
        ? h(
            'details',
            { class: 'tide-calc', open: this.calcOpen },
            h('summary', {}, t('card.calc')),
            h(
              'table',
              { class: 'tide-calc-table' },
              h(
                'tbody',
                {},
                ...m.formulas.map((f) =>
                  h(
                    'tr',
                    {},
                    h('th', { scope: 'row' }, f.label),
                    h('td', { class: 'tide-calc-f' }, f.formula, f.hint ? h('div', { class: 'tide-muted' }, f.hint) : null),
                    h('td', { class: `tide-num ${f.tone ? `tide-chg ${f.tone}` : ''}` }, f.value),
                  ),
                ),
              ),
            ),
            h('p', { class: 'tide-muted tide-small-text' }, t('card.calcNote')),
          )
        : null,
      m.similar
        ? h(
            'details',
            { class: 'tide-calc' },
            h('summary', {}, t('card.similar')),
            h('p', { class: 'tide-story' }, m.similar.headline),
            h('ul', { class: 'tide-facts' }, ...m.similar.rows.map((x) => h('li', {}, x))),
            h('p', { class: 'tide-muted tide-small-text' }, m.similar.caveat),
          )
        : null,
      m.sameSession.length
        ? h(
            'div',
            { class: 'tide-same-bar' },
            h('span', { class: 'tide-muted' }, t('card.sameSession')),
            ...m.sameSession
              .slice(0, SAME_SESSION_MAX)
              .map((e) => h('button', { class: 'tide-link', type: 'button', 'data-act': 'open', 'data-id': e.id }, `${TYPE_LETTER[e.type]} · ${e.label}`)),
            m.sameSession.length > SAME_SESSION_MAX ? h('span', { class: 'tide-muted' }, t('card.andMore', { n: m.sameSession.length - SAME_SESSION_MAX })) : null,
          )
        : null,
      ...st.caveats.map((c) => h('p', { class: 'tide-muted tide-small-text' }, c)),
      m.aligned ? h('button', { class: 'tide-btn tide-primary', type: 'button', 'data-act': 'compare' }, t('card.comparePast', { type: t(`typeLower.${m.type}`) })) : null,
    ];
    if (spark && m.drawSpark) m.drawSpark(spark);
    return nodes;
  }
}
