/**
 * Widget component: the "Events" menu — master switch, per-type toggles with counts / loading /
 * plan issues, and the marker legend. Pure view: TideChart handles the `data-evmaster` and
 * `data-evtype` checkbox changes in its popover handler.
 */
import { EVENT_TYPES, type EventType, type Instrument } from '../../core/types';
import type { Translate } from '../i18n';
import { TYPE_LETTER } from '../eventStory';
import { h } from '../../ui/dom';

export interface EventsMenuModel {
  enabled: boolean;
  types: readonly EventType[];
  counts: ReadonlyMap<EventType, number>;
  /** Per-type reason it could not be loaded (plan, quota, …). */
  issues: ReadonlyMap<EventType, string>;
  loading: boolean;
  instrumentKind: Instrument['kind'] | undefined;
  bench: string | null;
}

/** Event types that never occur for an instrument kind (crypto has none; funds only distributions). */
export function eventTypeApplies(kind: Instrument['kind'] | undefined, type: EventType): boolean {
  if (kind === 'crypto') return false;
  return kind === 'equity' || type === 'dividend' || type === 'split';
}

export function buildEventsMenu(m: EventsMenuModel, t: Translate): HTMLElement[] {
  return [
    h('div', { class: 'tide-pop-title' }, t('events.title')),
    h('label', { class: 'tide-check' }, h('input', { type: 'checkbox', 'data-evmaster': '1', checked: m.enabled }), t('events.show')),
    h('div', { class: 'tide-pop-label' }, t('events.types')),
    ...EVENT_TYPES.map((type) => {
      const on = m.types.includes(type);
      const na = !eventTypeApplies(m.instrumentKind, type);
      const note = na
        ? t('events.notApplicable')
        : m.issues.has(type)
          ? ` — ${m.issues.get(type)}`
          : on && m.enabled && m.loading
            ? t('events.loading')
            : on && m.enabled
              ? ` — ${m.counts.get(type) ?? 0}`
              : '';
      return h(
        'label',
        { class: 'tide-check' },
        h('input', { type: 'checkbox', 'data-evtype': type, checked: on, disabled: na }),
        h('span', { class: 'tide-type-letter', 'aria-hidden': 'true' }, TYPE_LETTER[type]),
        ` ${t(`type.${type}`)}`,
        h('span', { class: 'tide-muted' }, note),
      );
    }),
    h('p', { class: 'tide-pop-note' }, t('events.markerNote'), m.bench ? t('events.benchNote', { bench: m.bench }) : ''),
  ];
}
