/**
 * Plain-language description of a corporate event: what happened, the numbers the source
 * published, and what the price did in the first session that could react — plus the engine's
 * calculations written out as formulas with the actual numbers substituted.
 *
 * Only wording lives here, and every word comes from the message catalog (ADR-0016, keys `story.*`,
 * `calc.*`, `similar.*`): every number comes from the source or from domain/research
 * (alignment, surprise, % changes, σ, matching). Nothing is inferred that the data does not say.
 */
import type { EventType, MarketEvent } from '../core/shared';
import type { SessionCalendar } from '../core/market-data';
import {
  ENGINE_DEFAULTS,
  alignEvent,
  epsSurprise,
  eventTrajectory,
  reactionSummary,
  revenueGrowth,
  type EpsSurprise,
  type EventMetrics,
  type SimilarMatch,
} from '../core/research';
import { dateKey } from '../core/shared';
import type { Bar } from '../core/shared';
import type { Formatters } from '../view/model';
import type { EventsResponse } from '../data/source';
import type { Translate } from './i18n';

export interface StoryFigure {
  label: string;
  value: string;
  tone?: 'up' | 'down';
}

export interface EventStory {
  /** "Quarterly report · Apple Inc." */
  title: string;
  /** "2 Nov 2026, after the market closes" */
  when: string;
  /** What happened, one or two sentences; null when the source has no facts beyond the date. */
  what: string | null;
  figures: StoryFigure[];
  /** Extra fact lines (trades, context). */
  facts: string[];
  /** What the price did around the event, or why that is not known yet. */
  reaction: string | null;
  /** Move over the following sessions (close of session +N vs close before the event). */
  after: string | null;
  caveats: string[];
  /** One line for lists, selects and screen-reader announcements. */
  short: string;
  surprise: EpsSurprise | null;
}

/** One letter per type on the event strip. */
export const TYPE_LETTER: Record<EventType, string> = { earnings: 'E', dividend: 'D', split: 'S', insider: 'I', analyst: 'A', press: 'P', filing: 'F' };

export interface StoryContext {
  name: string;
  daily: readonly Bar[];
  dailyLoaded: boolean;
  cal: SessionCalendar;
  fmt: Formatters;
  /** Translator of the Tide instance (ADR-0016). */
  t: Translate;
  priceDecimals: number;
  metrics?: EventMetrics | null;
  context?: EventsResponse['context'];
}

/** Days after the reaction session to summarise in `after`. */
const AFTER_SESSIONS = ENGINE_DEFAULTS.horizon;

export function describeEvent(ev: MarketEvent, ctx: StoryContext): EventStory {
  const { fmt, cal, daily, t } = ctx;
  const cur = ev.figures?.currency ?? (ev.details?.kind === 'dividend' ? ev.details.currency : 'USD');
  const money = (v: number, d = moneyDecimals(v)) => `${fmt.price(v, d)} ${cur === 'USD' ? '$' : cur}`;
  const big = (v: number) => bigMoney(v, fmt, cur, t);
  const price = (v: number) => money(v, ctx.priceDecimals);
  const m = ctx.metrics ?? null;
  const day = fmt.date(dateKey(ev.date));
  const s = ev.type === 'earnings' ? epsSurprise(ev.figures) : null;
  const name = ctx.name;
  const timing = t(`story.timing.${ev.timing}`);

  let title = t('story.title.default', { name });
  let when = t('story.when', { day, timing });
  let what: string | null = null;
  const figures: StoryFigure[] = [];
  const facts: string[] = [];
  const caveats: string[] = [];
  const shortParts = [day];

  switch (ev.type) {
    case 'earnings': {
      const f = ev.figures;
      title = t('story.title.earnings', { name });
      shortParts.push(t(`story.timingShort.${ev.timing}`));
      if (f) {
        if (f.epsActual !== null) figures.push({ label: t('story.fig.epsActual'), value: money(f.epsActual) });
        if (f.epsEstimate !== null) figures.push({ label: t('story.fig.epsEstimate'), value: money(f.epsEstimate) });
        if (s) {
          const pct = s.pct !== null ? ` (${fmt.pct(s.pct)})` : '';
          figures.push({
            label: t('story.fig.surprise'),
            value: s.verdict === 'inline' ? t('story.inline') : `${signed(s.diff, money)}${pct}`,
            tone: s.verdict === 'beat' ? 'up' : s.verdict === 'miss' ? 'down' : undefined,
          });
          const cmp =
            s.verdict === 'beat'
              ? t('story.beatBy', { diff: money(Math.abs(s.diff)), pct })
              : s.verdict === 'miss'
                ? t('story.missBy', { diff: money(Math.abs(s.diff)), pct })
                : t('story.matched');
          what = t('story.epsVs', { actual: money(s.actual), estimate: money(s.estimate), cmp });
          shortParts.push(
            t('story.short.epsVs', {
              actual: money(s.actual),
              estimate: money(s.estimate),
              verdict: t(`story.verdict.${s.verdict}`),
              pct: s.pct !== null && s.verdict !== 'inline' ? `, ${fmt.pct(s.pct)}` : '',
            }),
          );
        } else if (f.epsActual !== null) {
          what = t('story.epsOnly', { actual: money(f.epsActual) });
          shortParts.push(t('story.short.eps', { actual: money(f.epsActual) }));
        } else if (f.epsEstimate !== null) {
          what = t('story.epsExpected', { estimate: money(f.epsEstimate) });
          shortParts.push(t('story.short.expected', { estimate: money(f.epsEstimate) }));
        } else what = t('story.noFigures');
        const st = f.statement;
        if (st && st.revenue !== null) {
          const g = revenueGrowth(st);
          figures.push({ label: t('story.fig.revenue'), value: big(st.revenue) });
          if (g !== null) figures.push({ label: t('story.fig.revenueYoY'), value: fmt.pct(g), tone: g > 0 ? 'up' : g < 0 ? 'down' : undefined });
          facts.push(
            t('story.revenue', {
              quarter: st.quarter,
              year: st.year,
              ended: fmt.date(dateKey(st.fiscalDate)),
              revenue: big(st.revenue),
              yearAgo: g !== null && st.revenueYearAgo !== null ? big(st.revenueYearAgo) : '',
              change: g === null ? '' : t(g >= 0 ? 'story.revenueGrowth' : 'story.revenueDecline', { pct: fmt.pct(Math.abs(g)).replace('+', '') }),
              netIncome: st.netIncome !== null ? big(st.netIncome) : '',
            }),
          );
        }
        caveats.push(t('story.caveat.earnings'));
      }
      const nq = ctx.context?.nextQuarter;
      if (nq && f?.epsActual === null)
        facts.push(
          t('story.consensus', {
            fiscal: fmt.date(dateKey(nq.fiscalDate)),
            eps: nq.epsAvg !== null ? money(nq.epsAvg) : t('common.na'),
            range: nq.epsLow !== null && nq.epsHigh !== null ? 1 : '',
            low: nq.epsLow !== null ? money(nq.epsLow) : '',
            high: nq.epsHigh !== null ? money(nq.epsHigh) : '',
            analysts: nq.analysts ?? '',
            revenue: nq.revenueAvg !== null ? big(nq.revenueAvg) : '',
          }),
        );
      break;
    }
    case 'dividend': {
      const d = ev.details?.kind === 'dividend' ? ev.details : null;
      title = t('story.title.dividend', { name });
      when = t('story.when.dividend', { day });
      if (d) {
        figures.push({ label: t('story.fig.perShare'), value: money(d.amount, Math.max(2, moneyDecimals(d.amount))) });
        const x = m?.extra?.type === 'dividend' ? m.extra : null;
        if (x) {
          figures.push({ label: t('story.fig.yield'), value: fmt.pct(x.yieldPct).replace('+', '') });
          if (x.changePct !== null) figures.push({ label: t('story.fig.vsPrevious'), value: fmt.pct(x.changePct), tone: x.changePct > 0.005 ? 'up' : x.changePct < -0.005 ? 'down' : undefined });
        }
        what =
          t('story.dividend', { amount: money(d.amount), day }) +
          (x
            ? t('story.dividendYield', {
                yield: fmt.pct(x.yieldPct).replace('+', ''),
                change:
                  x.changePct === null ? '' : t(x.changePct > 0.005 ? 'story.dividendRaised' : x.changePct < -0.005 ? 'story.dividendCut' : 'story.dividendSame'),
                changePct: x.changePct !== null ? fmt.pct(x.changePct) : '',
              })
            : '');
        shortParts.push(t('story.short.dividend', { amount: money(d.amount) }));
      }
      caveats.push(t('story.caveat.dividend'));
      break;
    }
    case 'split': {
      const d = ev.details?.kind === 'split' ? ev.details : null;
      title = t('story.title.split', { name, description: d?.description ?? '' });
      when = t('story.when.split', { day });
      if (d) {
        const x = m?.extra?.type === 'split' ? m.extra : null;
        const each = d.fromFactor / d.toFactor;
        what = each >= 1 ? t('story.split', { n: fmtNum(each, fmt) }) : t('story.reverseSplit', { n: fmtNum(1 / each, fmt) });
        if (x) {
          figures.push({ label: t('story.fig.unadjusted'), value: fmt.pct(x.unadjustedGap) });
          facts.push(
            x.adjustedHistory === null
              ? t('story.split.noPrices')
              : x.adjustedHistory
                ? t('story.split.adjusted', { gap: fmt.pct(x.unadjustedGap) })
                : t('story.split.notAdjusted', { gap: fmt.pct(x.unadjustedGap) }),
          );
        }
        shortParts.push(d.description);
      }
      break;
    }
    case 'insider': {
      const d = ev.details?.kind === 'insider' ? ev.details : null;
      title = t('story.title.insider', { name });
      when = t('story.when.insider', { day });
      if (d) {
        if (d.sellValue > 0) figures.push({ label: t('story.fig.sales'), value: big(d.sellValue), tone: 'down' });
        if (d.buyValue > 0) figures.push({ label: t('story.fig.purchases'), value: big(d.buyValue), tone: 'up' });
        what =
          d.side === 'sell'
            ? t('story.insider.sell', { value: big(d.sellValue) })
            : d.side === 'buy'
              ? t('story.insider.buy', { value: big(d.buyValue) })
              : d.side === 'mixed'
                ? t('story.insider.mixed', { buy: big(d.buyValue), sell: big(d.sellValue) })
                : t('story.insider.none');
        for (const tr of d.trades.slice(0, 5))
          facts.push(
            t('story.insider.trade', {
              name: titleCase(tr.name),
              position: tr.position,
              shares: fmt.volume(tr.shares),
              value: big(tr.value),
              description: tr.description,
              indirect: tr.direct ? '' : 1,
            }),
          );
        if (d.trades.length > 5) facts.push(t('story.insider.more', { n: d.trades.length - 5 }));
        shortParts.push(
          d.side === 'sell'
            ? t('story.short.sales', { value: big(d.sellValue) })
            : d.side === 'buy'
              ? t('story.short.purchases', { value: big(d.buyValue) })
              : d.side === 'mixed'
                ? t('story.short.mixed')
                : t('story.short.none'),
        );
      }
      caveats.push(t('story.caveat.insider'));
      break;
    }
    case 'analyst': {
      const d = ev.details?.kind === 'analyst' ? ev.details : null;
      title = t('story.title.analyst', { firm: d?.firm ?? '', name });
      when = t('story.when.analyst', { day });
      if (d) {
        const x = m?.extra?.type === 'analyst' ? m.extra : null;
        if (d.ratingFrom || d.ratingTo)
          figures.push({ label: t('story.fig.rating'), value: d.ratingFrom && d.ratingFrom !== d.ratingTo ? `${d.ratingFrom} → ${d.ratingTo ?? '—'}` : (d.ratingTo ?? '—') });
        if (d.targetTo !== null)
          figures.push({ label: t('story.fig.target'), value: d.targetFrom !== null && d.targetFrom !== d.targetTo ? `${money(d.targetFrom)} → ${money(d.targetTo)}` : money(d.targetTo) });
        if (x?.upsidePct != null) figures.push({ label: t('story.fig.targetVsPrice'), value: fmt.pct(x.upsidePct), tone: x.upsidePct > 0 ? 'up' : 'down' });
        what =
          `${d.firm} ${actionWords(d.action, d.direction, t)}` +
          (d.ratingTo
            ? d.ratingFrom && d.ratingFrom !== d.ratingTo
              ? t('story.analyst.ratingChange', { from: d.ratingFrom, to: d.ratingTo })
              : t('story.analyst.rating', { to: d.ratingTo })
            : '') +
          (d.targetTo !== null
            ? d.targetFrom !== null && d.targetFrom !== d.targetTo
              ? t('story.analyst.targetChange', {
                  up: d.targetTo > d.targetFrom ? 1 : '',
                  from: money(d.targetFrom),
                  to: money(d.targetTo),
                  pct: x?.targetChangePct != null ? fmt.pct(x.targetChangePct) : '',
                })
              : t('story.analyst.target', { to: money(d.targetTo) })
            : '') +
          '.';
        shortParts.push(`${d.firm}: ${d.action}${d.ratingTo ? ` ${d.ratingTo}` : ''}`);
      }
      const pt = ctx.context?.priceTarget;
      if (pt) facts.push(t('story.analyst.consensus', { median: money(pt.median), low: money(pt.low), high: money(pt.high) }));
      const rc = ctx.context?.recommendations?.[0];
      if (rc)
        facts.push(t('story.analyst.recommendations', { strongBuy: rc.strongBuy, buy: rc.buy, hold: rc.hold, sell: rc.sell, strongSell: rc.strongSell }));
      break;
    }
    case 'press': {
      const d = ev.details?.kind === 'press' ? ev.details : null;
      title = t('story.title.press', { name });
      when = d?.instant != null ? t('story.when.press', { day, time: fmt.time(d.instant).slice(0, 5), timing }) : t('story.when', { day, timing });
      what = d ? `«${d.title}»` : null;
      shortParts.push(d ? truncate(d.title, 70) : t('story.short.press'));
      caveats.push(t('story.caveat.press'));
      break;
    }
    case 'filing': {
      const d = ev.details?.kind === 'filing' ? ev.details : null;
      const form = d?.form ?? '';
      title = t('story.title.filing', { form, name });
      when = t('story.when.filing', { day });
      what = d
        ? t('story.filing', {
            what: form === '8-K' || form === '10-Q' || form === '10-K' ? t(`story.filing.${form}`) : t('story.filing.form', { form }),
            is8k: form === '8-K' ? 1 : '',
          })
        : null;
      if (d?.url) facts.push(t('story.filing.document', { url: d.url }));
      shortParts.push(d?.form ?? t('story.short.filing'));
      break;
    }
  }

  // ---- what the price did
  const a = alignEvent(ev, cal);
  let reaction: string | null = null;
  let after: string | null = null;
  let day0: number | null = null;
  const ref = t(ev.type === 'earnings' ? 'story.ref.report' : 'story.ref.event');
  if (!a.ok) reaction = t('story.reaction.notComputed', { reason: lower(t(`align.${a.code}`)) });
  else if (!ctx.dailyLoaded) reaction = t('story.reaction.dailyLoading');
  else {
    const sum = reactionSummary(ev, daily, cal);
    const lastDay = daily.length ? daily[daily.length - 1].t : -Infinity;
    const before = baseWords(ev, a.base, a.react, fmt, t);
    if (!sum?.base) reaction = t('story.reaction.noBase', { before, date: fmt.dateShort(a.base) });
    else if (!sum.react || sum.day0 === null) {
      reaction =
        a.react > lastDay
          ? t('story.reaction.notYet', { before, base: price(sum.base.c), date: fmt.dateShort(a.react) })
          : t('story.reaction.noReact', { before, base: price(sum.base.c), date: fmt.dateShort(a.react) });
    } else {
      day0 = sum.day0;
      const first =
        ev.type === 'dividend' || ev.type === 'split'
          ? t('story.reaction.thisSession')
          : ev.timing === 'dmh' || (ev.timing === 'unknown' && ev.type !== 'earnings')
            ? t('story.reaction.inSession', { date: fmt.dateShort(a.react) })
            : t(ev.type === 'earnings' ? 'story.reaction.firstAfterReport' : 'story.reaction.firstAfterEvent', { date: fmt.dateShort(a.react) });
      reaction = t('story.reaction.full', {
        before,
        base: price(sum.base.c),
        first,
        open: price(sum.react.o),
        gap: gapWords(sum.gap!, fmt, t),
        close: price(sum.react.c),
        day0: fmt.pct(sum.day0),
        ref,
        intraday: intraday(sum.gap!, sum.day0, t),
      });
      const tr = eventTrajectory(ev, daily, cal, { pre: -1, post: AFTER_SESSIONS });
      if (tr.ok) {
        const last = [...tr.points].reverse().find((p) => p.k > 0 && p.pct !== null);
        if (last && last.pct !== null) {
          after =
            last.k === AFTER_SESSIONS
              ? t('story.after.full', { n: AFTER_SESSIONS, date: fmt.dateShort(last.day), pct: fmt.pct(last.pct), ref })
              : t('story.after.partial', { k: last.k, n: AFTER_SESSIONS, date: fmt.dateShort(last.day), pct: fmt.pct(last.pct), ref });
        }
      }
    }
  }
  if (day0 !== null) shortParts.push(t('story.short.reaction', { pct: fmt.pct(day0) }));
  if (a.ok && a.noteCode) caveats.push(t(`align.note.${a.noteCode}`));
  caveats.push(t('story.caveat.source', { source: ev.source }));

  return { title, when, what, figures, facts, reaction, after, caveats, short: shortParts.join(' · '), surprise: s };
}

/** A formula of the engine with the numbers substituted. */
export interface FormulaLine {
  label: string;
  formula: string;
  value: string;
  tone?: 'up' | 'down';
  hint?: string;
}

/** The engine's calculations for one event, written out. Empty when the reaction is unknown. */
export function explainMetrics(m: EventMetrics, ev: MarketEvent, fmt: Formatters, priceDecimals: number, t: Translate): FormulaLine[] {
  const p = (v: number) => fmt.price(v, priceDecimals);
  const tone = (v: number | null) => (v === null ? undefined : v > 0 ? 'up' : v < 0 ? 'down' : undefined);
  const out: FormulaLine[] = [];
  if (!m.react) return out;
  const C0 = m.react.c;
  const O0 = m.react.o;
  const Cb = m.baseClose;
  if (m.r0 !== null) out.push({ label: t('calc.r0'), formula: `(C₀ − C₋₁) / C₋₁ = (${p(C0)} − ${p(Cb)}) / ${p(Cb)}`, value: fmt.pct(m.r0), tone: tone(m.r0) });
  if (m.gap !== null) out.push({ label: t('calc.gap'), formula: `(O₀ − C₋₁) / C₋₁ = (${p(O0)} − ${p(Cb)}) / ${p(Cb)}`, value: fmt.pct(m.gap), tone: tone(m.gap) });
  if (m.intra !== null) out.push({ label: t('calc.intra'), formula: `(C₀ − O₀) / O₀ = (${p(C0)} − ${p(O0)}) / ${p(O0)}`, value: fmt.pct(m.intra), tone: tone(m.intra) });
  const x = m.extra;
  if (x?.type === 'dividend') {
    out.push({ label: t('calc.divGap'), formula: `−D / C₋₁ = −${fmt.price(x.amount, Math.max(2, moneyDecimals(x.amount)))} / ${p(Cb)}`, value: fmt.pct(x.expectedGap) });
    if (x.residualGap !== null)
      out.push({
        label: t('calc.residualGap'),
        formula: t('calc.residualGapFormula', { gap: fmt.pct(m.gap!), yield: fmt.pct(x.yieldPct).replace('+', '') }),
        value: fmt.pct(x.residualGap),
        tone: tone(x.residualGap),
        hint: t('calc.residualGapHint'),
      });
  }
  if (m.benchmark) {
    const b = m.benchmark;
    if (m.ar0 !== null && b.r0 !== null)
      out.push({ label: t('calc.ar0'), formula: `R₀ − R₀(${b.symbol}) = ${fmt.pct(m.r0!)} − (${fmt.pct(b.r0)})`, value: fmt.pp(m.ar0), tone: tone(m.ar0), hint: t('calc.ar0Hint', { bench: b.symbol }) });
  }
  if (m.sigma !== null && m.z !== null) {
    const level = Math.abs(m.z) >= ENGINE_DEFAULTS.zUnusual ? t('calc.z.unusual') : Math.abs(m.z) >= 1 ? t('calc.z.notable') : t('calc.z.noise');
    out.push({
      label: t('calc.z'),
      formula: t('calc.zFormula', { what: m.benchmark ? 'AR₀' : 'R₀', sigma: fmt.pct(m.sigma).replace('+', ''), residuals: m.benchmark ? 1 : '', n: m.sigmaN }),
      value: `${m.z > 0 ? '+' : m.z < 0 ? '−' : ''}${fmt.price(Math.abs(m.z), 1)}σ`,
      tone: Math.abs(m.z) >= ENGINE_DEFAULTS.zUnusual ? tone(m.z) : undefined,
      hint: level,
    });
  }
  if (m.volumeRatio !== null)
    out.push({
      label: t('calc.volume'),
      formula: t('calc.volumeFormula', { n: ENGINE_DEFAULTS.volumeWindow }),
      value: `${fmt.price(m.volumeRatio, 1)}×`,
      hint: m.volumeRatio >= 2 ? t('calc.volume.high') : m.volumeRatio <= 0.7 ? t('calc.volume.low') : t('calc.volume.normal'),
    });
  if (m.rN !== null && m.horizonReached !== null) {
    out.push({ label: t('calc.drift', { n: m.horizonReached }), formula: `(C₊${m.horizonReached} − C₋₁) / C₋₁`, value: fmt.pct(m.rN), tone: tone(m.rN) });
    if (m.bharN !== null && m.benchmark?.rN != null)
      out.push({
        label: t('calc.bhar', { n: m.horizonReached }),
        formula: `R₊${m.horizonReached} − R₊${m.horizonReached}(${m.benchmark.symbol}) = ${fmt.pct(m.rN)} − (${fmt.pct(m.benchmark.rN)})`,
        value: fmt.pp(m.bharN),
        tone: tone(m.bharN),
      });
  }
  if (x?.type === 'earnings' && x.surprisePct !== null) out.push({ label: t('calc.surprise'), formula: t('calc.surpriseFormula'), value: fmt.pct(x.surprisePct), tone: tone(x.surprisePct) });
  if (x?.type === 'analyst' && x.upsidePct !== null) out.push({ label: t('calc.targetVsPrice'), formula: `(T − C₋₁) / C₋₁`, value: fmt.pct(x.upsidePct), tone: tone(x.upsidePct) });
  void ev;
  return out;
}

/** "In 3 of 5 similar past events the price rose…" — the matching result as text. */
export function describeSimilar(sm: SimilarMatch, fmt: Formatters, type: EventType, t: Translate): { headline: string; rows: string[]; caveat: string } | null {
  if (!sm.n) return null;
  const featureFmt = (v: number) =>
    type === 'analyst' || type === 'insider'
      ? v > 0
        ? t(type === 'analyst' ? 'similar.upgrade' : 'similar.buy')
        : v < 0
          ? t(type === 'analyst' ? 'similar.downgrade' : 'similar.sell')
          : t('similar.unchanged')
      : fmt.pct(v);
  const feature = t(`feature.${sm.feature.kind}`);
  const headline = t('similar.headline', {
    feature,
    value: featureFmt(sm.feature.value),
    n: sm.n,
    up: sm.up,
    median: fmt.pct(sm.medianR0!),
    medianAr: sm.medianAR0 !== null ? fmt.pp(sm.medianAR0) : '',
    min: fmt.pct(sm.minR0!),
    max: fmt.pct(sm.maxR0!),
  });
  const rows = sm.neighbours.map((n) =>
    t('similar.row', { date: fmt.date(dateKey(n.ev.date)), feature, value: featureFmt(n.feature), r0: fmt.pct(n.m.r0!), ar0: n.m.ar0 !== null ? fmt.pp(n.m.ar0) : '' }),
  );
  return { headline, rows, caveat: t('similar.caveat', { n: sm.n }) };
}

function baseWords(ev: MarketEvent, base: number, react: number, fmt: Formatters, t: Translate): string {
  if (ev.type === 'dividend') return t('story.base.dividend', { date: fmt.dateShort(base) });
  if (ev.type === 'split') return t('story.base.split', { date: fmt.dateShort(base) });
  const subj = t(ev.type === 'earnings' ? 'story.base.subjReport' : 'story.base.subjEvent');
  if (ev.timing === 'bmo') return t('story.base.bmo', { subj, date: fmt.dateShort(react) });
  if (ev.timing === 'dmh') return t('story.base.dmh', { subj, date: fmt.dateShort(react) });
  if (ev.timing === 'amc') return t('story.base.amc', { subj, date: fmt.dateShort(base) });
  return t('story.base.unknown', { date: fmt.dateShort(base) });
}

function actionWords(action: string, direction: 'up' | 'down' | 'flat', t: Translate): string {
  const a = action.toLowerCase();
  if (a === 'initiates') return t('story.analyst.initiates');
  if (a === 'reinstates') return t('story.analyst.reinstates');
  if (a === 'assumes') return t('story.analyst.assumes');
  if (a === 'upgrade') return t('story.analyst.up');
  if (a === 'downgrade') return t('story.analyst.down');
  return t(`story.analyst.${direction}`);
}

/** EPS is quoted in cents; keep extra digits only when the source has them. */
function moneyDecimals(v: number): number {
  for (let d = 2; d < 6; d++) if (Math.abs(Math.round(v * 10 ** d) - v * 10 ** d) < 1e-6) return d;
  return 6;
}

function bigMoney(v: number, fmt: Formatters, cur: string, t: Translate): string {
  const currency = cur === 'USD' ? '$' : cur;
  const a = Math.abs(v);
  if (a >= 1e9) return t('format.moneyBillion', { value: fmt.price(v / 1e9, 2), currency });
  if (a >= 1e6) return t('format.moneyMillion', { value: fmt.price(v / 1e6, 2), currency });
  if (a >= 1e3) return t('format.moneyThousand', { value: fmt.price(v / 1e3, 1), currency });
  return `${fmt.price(v, 0)} ${currency}`;
}

function fmtNum(v: number, fmt: Formatters): string {
  return Number.isInteger(v) ? fmt.price(v, 0) : fmt.price(v, 2);
}

function signed(v: number, money: (v: number) => string): string {
  return `${v > 0 ? '+' : v < 0 ? '−' : '±'}${money(Math.abs(v))}`;
}

function gapWords(gap: number, fmt: Formatters, t: Translate): string {
  if (Math.abs(gap) < 0.005) return t('story.gap.none');
  return t(gap > 0 ? 'story.gap.up' : 'story.gap.down', { pct: fmt.pct(gap) });
}

/** Was the session's own move in the same direction as the overnight gap? */
function intraday(gap: number, day0: number, t: Translate): string {
  if (Math.abs(gap) < 0.005) return '';
  if (gap > 0 && day0 < gap) return t(day0 > 0 ? 'story.intraday.partGiveBack' : 'story.intraday.fullGiveBack');
  if (gap < 0 && day0 > gap) return t(day0 < 0 ? 'story.intraday.partRecover' : 'story.intraday.fullRecover');
  return t(gap > 0 ? 'story.intraday.riseContinued' : 'story.intraday.dropContinued');
}

function titleCase(s: string): string {
  return s.toLowerCase().replace(/(^|[\s-])\S/g, (c) => c.toUpperCase());
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function lower(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}
