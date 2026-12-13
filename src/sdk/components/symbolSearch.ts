/**
 * Instrument search: a button that opens a combobox (WAI-ARIA combobox + listbox pattern).
 * Typing asks the source after a short pause; ↑/↓ move, Enter opens, Esc closes. Listings the
 * prototype cannot chart (no session calendar for their exchange) stay visible but disabled,
 * with the reason. Every listener, timer and request goes through the chart's ResourceTracker.
 */
import { h, clear, setText } from '../../ui/dom';
import type { InstrumentCatalog, InstrumentMatch } from '../../data/source';
import { InstrumentIndex } from './instrumentIndex';
import type { ResourceTracker } from '../resources';
import type { Translate } from '../i18n';

export interface SymbolSearchOptions {
  res: ResourceTracker;
  search: (query: string, signal: AbortSignal) => Promise<InstrumentMatch[]>;
  /** Browsable list (ADR-0018): loaded once on first open, then searched locally per keystroke. */
  catalog?: (signal: AbortSignal) => Promise<InstrumentCatalog>;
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
const MAX_ROWS = 50;
/** Rows per group in the browsing view (the box filters the whole list). */
const BROWSE_PER_GROUP = 25;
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
  private index: InstrumentIndex | null = null;
  private catalogState: 'idle' | 'loading' | 'ready' | 'failed' = 'idle';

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
    if (!this.input.value) {
      setText(this.status, this.opts.t('search.hint'));
      if (this.index) this.renderBrowse();
    }
    void this.loadCatalog();
  }

  /** One catalog load (the source caches it); then the empty box shows the browsable list. */
  private async loadCatalog(): Promise<void> {
    if (!this.opts.catalog || this.catalogState === 'loading' || this.catalogState === 'ready') return;
    this.catalogState = 'loading';
    if (!this.query) setText(this.status, this.opts.t('search.loadingList'));
    const ac = this.opts.res.request();
    try {
      const c = await this.opts.catalog(ac.signal);
      this.index = new InstrumentIndex(c.items, c.complete);
      this.catalogState = 'ready';
      if (this.query) this.onInput();
      else if (this.isOpen) this.renderBrowse();
    } catch {
      // without the list, typing still searches remotely (as before)
      this.catalogState = 'failed';
      if (!this.query && this.isOpen) setText(this.status, this.opts.t('search.hint'));
    } finally {
      this.opts.res.done(ac);
    }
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
      if (this.index) return this.renderBrowse();
      this.render([]);
      setText(this.status, '');
      return;
    }
    if (this.catalogState === 'loading') return setText(this.status, this.opts.t('search.loadingList'));
    if (this.index) {
      // local first, no network; the remote search only for what the list cannot answer
      const local = this.index.search(q, MAX_ROWS);
      this.render(local.matches, local.total);
      if (!local.needsRemote) return;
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
      const remote = await this.opts.search(q, ac.signal);
      // keep the local matches first; remote rows add listings the catalog does not hold
      const local = this.index?.search(q, MAX_ROWS).matches ?? [];
      const seen = new Set(local.map((m) => `${m.symbol}|${m.exchange}`));
      const found = [...local, ...remote.filter((m) => !seen.has(`${m.symbol}|${m.exchange}`))];
      this.cache.set(q.toUpperCase(), found);
      if (this.query === q) this.render(found);
    } catch (e) {
      if (ac.signal.aborted) return;
      if (this.query === q) {
        if (this.index?.search(q, 1).matches.length) return;
        this.render([]);
        setText(this.status, this.opts.t('search.failed', { reason: this.opts.describeError?.(e) ?? (e as Error).message }));
      }
    } finally {
      this.opts.res.done(ac);
      if (this.ac === ac) this.ac = null;
    }
  }

  /** Empty box: the catalog grouped by kind, chartable groups first (role=group per section). */
  private renderBrowse(): void {
    if (!this.index) return;
    clear(this.list);
    this.items = [];
    const t = this.opts.t;
    for (const g of this.index.browse(BROWSE_PER_GROUP)) {
      const hid = `${this.id}-g-${g.group}`;
      const group = h('li', { role: 'group', class: 'tide-search-group', 'aria-labelledby': hid });
      const ul = h('ul', { role: 'presentation', class: 'tide-search-sublist' });
      group.append(h('div', { id: hid, class: 'tide-search-ghead tide-muted' }, t('search.group', { group: t(`search.group.${g.group}`), n: g.total })), ul);
      for (const m of g.items) ul.append(this.option(m, this.items.push(m) - 1));
      this.list.append(group);
    }
    this.input.setAttribute('aria-expanded', this.items.length ? 'true' : 'false');
    setText(this.status, t('search.browseHint', { n: this.index.size }));
    this.setActive(this.items.findIndex((m) => m.supported));
  }

  private option(m: InstrumentMatch, i: number): HTMLElement {
    const known = this.opts.known?.() ?? new Set<string>();
    const t = this.opts.t;
    const meta = [m.exchange, m.type, m.currency].filter(Boolean).join(' · ');
    return h(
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
        );
  }

  private render(found: InstrumentMatch[], total = found.length): void {
    this.items = found.slice(0, MAX_ROWS);
    clear(this.list);
    const t = this.opts.t;
    this.items.forEach((m, i) => this.list.append(this.option(m, i)));
    const open = this.items.filter((m) => m.supported).length;
    this.input.setAttribute('aria-expanded', this.items.length ? 'true' : 'false');
    setText(
      this.status,
      !this.query ? '' : !total ? t('search.none') : t('search.found', { n: total, shown: total > MAX_ROWS ? MAX_ROWS : '', open }),
    );
    this.setActive(this.items.findIndex((m) => m.supported));
  }

  private setActive(i: number): void {
    this.active = i;
    const opts = [...this.list.querySelectorAll<HTMLElement>('[role="option"]')];
    opts.forEach((li, k) => li.setAttribute('aria-selected', k === i ? 'true' : 'false'));
    if (i >= 0) {
      this.input.setAttribute('aria-activedescendant', `${this.id}-o${i}`);
      opts[i]?.scrollIntoView?.({ block: 'nearest' });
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
    this.list.scrollTop = 0;
    this.opts.onPick(m);
  }
}
