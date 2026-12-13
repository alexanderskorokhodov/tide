/**
 * Developer Diagnostics Mode (ADR-0017): `createTide(el, { diagnostics: true })`.
 *
 * A collapsible panel over the chart for the people who build and integrate Tide. It shows the
 * runtime's own vocabulary verbatim — transport / data / market states, generation, stream and
 * update-classifier counters, frame CPU time, history cache and loader, subscriptions and
 * tracked resources — next to the semantic status the end user sees, so the projection can be
 * checked by eye. Never shown in the default (end-user) presentation; built only from
 * `getDiagnostics()` and the status view, so it exposes nothing the public API does not.
 * Provider quota (API credits) is not here: it belongs to the host's account tooling.
 */
import { h, clear } from '../ui/dom';
import type { TideDiagnostics, TimingSummary } from './types';
import type { MarketDataStatusView } from '../view/dataStatus';

const ms = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`);
const timing = (t: TimingSummary | undefined) => (t && t.count ? `p50 ${ms(t.p50)} · p95 ${ms(t.p95)} · max ${ms(t.max)} (${t.count})` : '—');
const clock = (t: number | null) => (t ? new Date(t).toISOString().slice(11, 19) + 'Z' : '—');

export class DiagnosticsPanel {
  readonly root: HTMLElement;
  private readonly body: HTMLElement;
  private open = true;

  constructor() {
    this.body = h('div', { class: 'tide-diag-body' });
    const toggle = h('button', { class: 'tide-diag-toggle', type: 'button', 'aria-expanded': 'true' }, 'Diagnostics');
    toggle.addEventListener('click', () => {
      this.open = !this.open;
      toggle.setAttribute('aria-expanded', String(this.open));
      this.body.hidden = !this.open;
    });
    this.root = h('section', { class: 'tide-diag', 'aria-label': 'Developer diagnostics' }, toggle, this.body);
  }

  render(d: TideDiagnostics, status: MarketDataStatusView | null): void {
    if (!this.open) return;
    const rows: [string, string][] = [
      ['status (user)', status ? `${status.kind} · tone ${status.tone}${status.reasons.length ? ` · ${status.reasons.join(', ')}` : ''}` : '—'],
      ['transport / data', `${d.transport} / ${d.dataState}`],
      ['series', `${d.symbol} ${d.interval} · bars ${d.bars} · gen ${d.generation}`],
      ['last update', clock(d.lastUpdateAt)],
      ['stream', `dup ${d.duplicatesIgnored} · late ${d.lateObservations} · stale resp ${d.staleResponsesIgnored} · gaps ${d.gaps}`],
    ];
    if (d.updates) rows.push(['classifier', Object.entries(d.updates).map(([k, v]) => `${k} ${v}`).join(' · ')]);
    if (d.render) {
      rows.push(['frame CPU', timing(d.render.frame)]);
      rows.push(['renderer', `${d.render.renderer} · surfaces ${d.render.surfaces} · ${(d.render.backingBytes / 1048576).toFixed(1)} MB · partial ${d.render.partialFrames}`]);
    }
    rows.push(['repaints', `base ${d.renders} · overlay ${d.overlayRenders}`]);
    if (d.timing) rows.push(['first show / fresh', `${ms(d.timing.firstShowMs)} (${d.timing.firstShowFrom ?? '—'}) / ${ms(d.timing.firstFreshMs)}`]);
    if (d.history) {
      const c = d.history.cache;
      const l = d.history.loader;
      rows.push(['history cache', `series ${c.series} · bars ${c.bars} · hit ${c.hits} · stale ${c.staleHits} · miss ${c.misses} · evict ${c.evictions}`]);
      rows.push(['loader', `started ${l.started} · coalesced ${l.coalesced} · aborted ${l.aborted} · in flight ${l.inFlight} · queued ${l.queued}`]);
    }
    rows.push(['subscriptions', `instance ${d.instanceSubscriptions} · source ${d.sourceSubscriptions ?? '—'}`]);
    rows.push(['resources', Object.entries(d.resources).map(([k, v]) => `${k} ${v}`).join(' · ')]);
    rows.push(['state', `${d.stateBytes} B · writes ${d.stateWrites}`]);
    const last = d.errors[d.errors.length - 1];
    rows.push(['errors', d.errors.length ? `${d.errors.length} · last ${last.kind}: ${last.message}` : '0']);
    clear(this.body);
    this.body.append(h('dl', { class: 'tide-diag-list' }, ...rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])));
  }
}
