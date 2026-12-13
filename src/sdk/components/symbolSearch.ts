/**
 * Instrument search: a button that opens a combobox (WAI-ARIA combobox + listbox pattern).
 * Typing asks the source after a short pause; ↑/↓ move, Enter opens, Esc closes. Listings the
 * prototype cannot chart (no session calendar for their exchange) stay visible but disabled,
 * with the reason. Every listener, timer and request goes through the chart's ResourceTracker.
 */
import { h, clear, setText } from '../../ui/dom';
import type { InstrumentMatch } from '../../data/source';
import type { ResourceTracker } from '../resources';
import type { Translate } from '../i18n';

export interface SymbolSearchOptions {
  res: ResourceTracker;
  search: (query: string, signal: AbortSignal) => Promise<InstrumentMatch[]>;
  onPick: (match: InstrumentMatch) => void;
  /** Symbols already in the chart's list: marked as such in the results. */
  known?: () => ReadonlySet<string>;
  /** Translator of the chart (ADR-0016). */
  t: Translate;
  /** Localized text for a failed search (by error kind); defaults to the error message. */
  describeError?: (e: unknown) => string;
}

/** Pause after the last keystroke before asking the source (each search is one API call). */
const DEBOUNCE_MS = 300;
const MAX_ROWS = 20;
let seq = 0;

export class SymbolSearch {
  readonly root: HTMLElement;
  readonly button: HTMLButtonElement;
  private readonly panel: HTMLElement;
  private readonly input: HTMLInputElement;
  private readonly list: HTMLUListElement;
  private readonly status: HTMLElement;
  private readonly id = `tide-search-${++seq}`;
  private readonly cache = new Map<string, InstrumentMatch[]>();
  private items: InstrumentMatch[] = [];
  private active = -1;
  private timer = -1;
  private ac: AbortController | null = null;
  private query = '';

  constructor(private readonly opts: SymbolSearchOptions) {
    const { res, t } = opts;
    this.button = h(
      'button',
      { class: 'tide-btn tide-search-btn', type: 'button', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', title: t('search.buttonTitle') },
      h('span', { 'aria-hidden': 'true', class: 'tide-search-icon' }),
      h('span', { class: 'tide-search-label' }, t('search.button')),
    );
    this.input = h('input', {
      class: 'tide-search-input',
      type: 'search',
      role: 'combobox',
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: t('search.placeholder'),
      'aria-label': t('search.inputLabel'),
      'aria-autocomplete': 'list',
      'aria-expanded': 'false',
      'aria-controls': `${this.id}-list`,
    });
    this.list = h('ul', { class: 'tide-search-list', role: 'listbox', id: `${this.id}-list`, 'aria-label': t('search.listLabel') });
    this.status = h('div', { class: 'tide-search-status tide-muted', role: 'status' });
    this.panel = h('div', { class: 'tide-search-panel', hidden: true }, this.input, this.status, this.list);
    this.root = h('div', { class: 'tide-search' }, this.button, this.panel);

    res.listen(this.button, 'click', () => (this.isOpen ? this.close(true) : this.open()));
    res.listen(this.input, 'input', () => this.onInput());
    res.listen(this.input, 'keydown', (e: KeyboardEvent) => this.onKey(e));
    res.listen(this.list, 'mousedown', (e: MouseEvent) => e.preventDefault()); // keep focus in the input
    res.listen(this.list, 'click', (e: MouseEvent) => {
      const li = (e.target as HTMLElement).closest<HTMLElement>('[data-i]');
      if (li) this.pick(Number(li.dataset.i));
    });
    res.listen(document, 'pointerdown', (e: Event) => {
      if (this.isOpen && !this.root.contains(e.target as Node)) this.close(false);
    });
  }

  get isOpen(): boolean {
    return !this.panel.hidden;
  }

  open(): void {
    this.panel.hidden = false;
    this.button.setAttribute('aria-expanded', 'true');
    this.input.focus();
    this.input.select();
    if (!this.input.value) setText(this.status, this.opts.t('search.hint'));
  }

  close(focusButton: boolean): void {
    if (!this.isOpen) return;
    this.cancel();
    this.panel.hidden = true;
    this.button.setAttribute('aria-expanded', 'false');
    this.input.setAttribute('aria-expanded', 'false');
    this.input.removeAttribute('aria-activedescendant');
    if (focusButton) this.button.focus();
  }

  private cancel(): void {
    if (this.timer !== -1) this.opts.res.clearTimeout(this.timer);
    this.timer = -1;
    this.ac?.abort();
    this.ac = null;
  }

  private onInput(): void {
    const q = this.input.value.trim();
    this.cancel();
    this.query = q;
    if (!q) {
      this.render([]);
      setText(this.status, '');
      return;
    }
    const hit = this.cache.get(q.toUpperCase());
    if (hit) return this.render(hit);
    setText(this.status, this.opts.t('search.searching'));
    this.timer = this.opts.res.timeout(() => {
      this.timer = -1;
      void this.run(q);
    }, DEBOUNCE_MS);
  }

  private async run(q: string): Promise<void> {
    const ac = this.opts.res.request();
    this.ac = ac;
    try {
      const found = await this.opts.search(q, ac.signal);
      this.cache.set(q.toUpperCase(), found);
      if (this.query === q) this.render(found);
    } catch (e) {
      if (ac.signal.aborted) return;
      if (this.query === q) {
        this.render([]);
        setText(this.status, this.opts.t('search.failed', { reason: this.opts.describeError?.(e) ?? (e as Error).message }));
      }
    } finally {
      this.opts.res.done(ac);
      if (this.ac === ac) this.ac = null;
    }
  }

  private render(found: InstrumentMatch[]): void {
    this.items = found.slice(0, MAX_ROWS);
    clear(this.list);
    const known = this.opts.known?.() ?? new Set<string>();
    const t = this.opts.t;
    this.items.forEach((m, i) => {
      const meta = [m.exchange, m.type, m.currency].filter(Boolean).join(' · ');
      this.list.append(
        h(
          'li',
          {
            id: `${this.id}-o${i}`,
            role: 'option',
            class: `tide-search-opt${m.supported ? '' : ' is-disabled'}`,
            'data-i': i,
            'aria-selected': 'false',
            'aria-disabled': m.supported ? null : 'true',
          },
          h('span', { class: 'tide-search-sym' }, m.symbol),
          h('span', { class: 'tide-search-name' }, m.name),
          h('span', { class: 'tide-search-meta tide-muted' }, m.supported ? (known.has(m.symbol) ? `${meta}${t('search.inList')}` : meta) : `${meta} — ${this.reasonText(m)}`),
        ),
      );
    });
    const open = this.items.filter((m) => m.supported).length;
    this.input.setAttribute('aria-expanded', this.items.length ? 'true' : 'false');
    setText(
      this.status,
      !this.query ? '' : !found.length ? t('search.none') : t('search.found', { n: found.length, shown: found.length > MAX_ROWS ? MAX_ROWS : '', open }),
    );
    this.setActive(this.items.findIndex((m) => m.supported));
  }

  private setActive(i: number): void {
    this.active = i;
    [...this.list.children].forEach((li, k) => li.setAttribute('aria-selected', k === i ? 'true' : 'false'));
    if (i >= 0) {
      this.input.setAttribute('aria-activedescendant', `${this.id}-o${i}`);
      (this.list.children[i] as HTMLElement | undefined)?.scrollIntoView?.({ block: 'nearest' });
    } else this.input.removeAttribute('aria-activedescendant');
  }

  private onKey(e: KeyboardEvent): void {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!this.items.length) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      this.setActive((this.active + step + this.items.length) % this.items.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (this.active >= 0) this.pick(this.active);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.close(true);
    } else if (e.key === 'Tab') {
      this.close(false);
    }
  }

  /** Why a listing cannot be opened: localized by code, else the source's text. */
  private reasonText(m: InstrumentMatch): string {
    const t = this.opts.t;
    if (m.reasonCode) return t(`search.reason.${m.reasonCode}`, { exchange: m.exchange });
    return m.reason ?? t('search.unavailable');
  }

  private pick(i: number): void {
    const m = this.items[i];
    if (!m) return;
    if (!m.supported) {
      setText(this.status, this.opts.t('search.unsupported', { symbol: m.symbol, exchange: m.exchange, reason: this.reasonText(m) }));
      return;
    }
    this.close(true);
    this.input.value = '';
    this.query = '';
    this.render([]);
    this.opts.onPick(m);
  }
}
