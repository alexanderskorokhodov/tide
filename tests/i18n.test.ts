import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOGS, createI18n, resolveLocale } from '../src/sdk/i18n';
import { en } from '../src/sdk/i18n/en';
import { ru } from '../src/sdk/i18n/ru';
import { makeFormatters } from '../src/sdk/format';
import type { Message, MessageHelpers } from '../src/sdk/i18n/types';

const nbsp = (s: string) => s.replace(/[  ]/g, ' ');

describe('locale resolution (ADR-0016)', () => {
  it('auto: first browser language with a catalog wins, keeping the full tag for formatting', () => {
    expect(resolveLocale('auto', ['ru-RU', 'en-US'])).toEqual({ language: 'ru', formatLocale: 'ru-RU', source: 'browser' });
    expect(resolveLocale(undefined, ['en-GB', 'ru'])).toEqual({ language: 'en', formatLocale: 'en-GB', source: 'browser' });
    expect(resolveLocale('', ['de-DE', 'ru-UA'])).toEqual({ language: 'ru', formatLocale: 'ru-UA', source: 'browser' });
  });

  it('auto: no supported browser language (or none at all) → English', () => {
    expect(resolveLocale('auto', ['de-DE', 'fr'])).toEqual({ language: 'en', formatLocale: 'en', source: 'default' });
    expect(resolveLocale('auto', [])).toEqual({ language: 'en', formatLocale: 'en', source: 'default' });
    expect(resolveLocale('auto', ['not a tag', ''])).toEqual({ language: 'en', formatLocale: 'en', source: 'default' });
  });

  it('explicit option beats the browser; case and region are normalised', () => {
    expect(resolveLocale('ru', ['en-US'])).toEqual({ language: 'ru', formatLocale: 'ru', source: 'option' });
    expect(resolveLocale('RU-ru', ['en-US'])).toEqual({ language: 'ru', formatLocale: 'ru-RU', source: 'option' });
    expect(resolveLocale('en', ['ru-RU'])).toEqual({ language: 'en', formatLocale: 'en', source: 'option' });
  });

  it('explicit tag without a catalog keeps its formatting, words fall back to English (v0.1 compatible)', () => {
    expect(resolveLocale('de-DE', ['ru-RU'])).toEqual({ language: 'en', formatLocale: 'de-DE', source: 'option' });
  });

  it('an invalid explicit tag is ignored in favour of auto', () => {
    expect(resolveLocale('???', ['ru-RU'])).toEqual({ language: 'ru', formatLocale: 'ru-RU', source: 'browser' });
  });

  it('integrator catalogs become selectable languages (exact tag before language subtag)', () => {
    expect(resolveLocale('auto', ['de-AT'], ['en', 'ru', 'de'])).toMatchObject({ language: 'de', formatLocale: 'de-AT' });
    expect(resolveLocale('auto', ['pt-BR'], ['en', 'pt', 'pt-BR'])).toMatchObject({ language: 'pt-BR' });
  });
});

describe('catalogs', () => {
  it('ru has every en key, and no keys en does not have', () => {
    const enKeys = Object.keys(en).sort();
    const ruKeys = Object.keys(ru).sort();
    expect(enKeys.filter((k) => !(k in ru))).toEqual([]);
    expect(ruKeys.filter((k) => !(k in en))).toEqual([]);
  });

  it('every built-in catalog is complete', () => {
    for (const [lang, cat] of Object.entries(BUILTIN_CATALOGS)) {
      const missing = Object.keys(en).filter((k) => cat[k] === undefined);
      expect({ lang, missing }).toEqual({ lang, missing: [] });
    }
  });

  it('no message is empty, and string placeholders match between en and ru', () => {
    const names = (m: Message) => (typeof m === 'string' ? [...m.matchAll(/\{(\w+)\}/g)].map((x) => x[1]).sort() : null);
    for (const [k, m] of Object.entries(en) as [keyof typeof en, Message][]) {
      const r = ru[k];
      expect(typeof m === 'string' ? m.length : 1, k).toBeGreaterThan(0);
      expect(typeof r === 'string' ? r.length : 1, k).toBeGreaterThan(0);
      const a = names(m);
      const b = names(r);
      if (a && b) expect(b, k).toEqual(a);
    }
  });

  it('function messages render without throwing for sample params', () => {
    const h: MessageHelpers = { plural: (_n, f) => f.other };
    const p = { n: 3, k: 1, attempt: 2, seconds: '1.5', time: '10:00', asOf: '10:00', text: 'x', symbol: 'AAPL', reason: 'r', where: 'w', missing: 'MSFT' };
    for (const cat of [en, ru] as Record<string, Message>[])
      for (const m of Object.values(cat)) if (typeof m === 'function') expect(typeof m(p, h)).toBe('string');
  });

  it('English UI text contains no Cyrillic', () => {
    const h: MessageHelpers = { plural: (_n, f) => f.other };
    for (const [k, m] of Object.entries(en) as [string, Message][]) {
      const s = typeof m === 'string' ? m : m({}, h);
      expect(/[А-Яа-яЁё]/.test(s), k).toBe(false);
    }
  });
});

describe('translator', () => {
  it('interpolates, pluralises and falls back en → key', () => {
    const r = createI18n({ locale: 'ru' });
    expect(r.t('notice.eventsNone', { symbol: 'AAPL' })).toBe('Для AAPL нет событий выбранных типов в источнике.');
    expect(r.t('legend.gapBefore', { n: 1 })).toContain('1 бар ');
    expect(r.t('legend.gapBefore', { n: 3 })).toContain('3 бара ');
    expect(r.t('legend.gapBefore', { n: 5 })).toContain('5 баров ');
    const e = createI18n({ locale: 'en' });
    expect(e.t('legend.gapBefore', { n: 1 })).toContain('1 bar ');
    expect(e.t('legend.gapBefore', { n: 2 })).toContain('2 bars ');
    expect(e.t('no.such.key')).toBe('no.such.key');
  });

  it('auto with a Russian browser speaks Russian; with no browser info, English', () => {
    expect(createI18n({ browserLanguages: ['ru-RU'] }).t('status.closed')).toBe('Сессия закрыта');
    expect(createI18n({ browserLanguages: ['ja-JP'] }).t('status.closed')).toBe('Market closed');
    expect(createI18n({}).t('status.closed')).toBe('Market closed');
  });

  it('integrator overrides win, extra languages work, missing keys fall back to English', () => {
    const i = createI18n({ locale: 'de', messages: { de: { 'status.closed': 'Markt geschlossen' }, en: { 'status.loading': 'Fetching…' } } });
    expect(i.language).toBe('de');
    expect(i.t('status.closed')).toBe('Markt geschlossen');
    expect(i.t('status.loading')).toBe('Fetching…'); // integrator's English before built-in English
    expect(i.t('common.retry')).toBe('Retry');
    const o = createI18n({ locale: 'ru', messages: { ru: { 'common.retry': 'Ещё раз' } } });
    expect(o.t('common.retry')).toBe('Ещё раз');
    expect(o.t('common.close')).toBe('Закрыть');
  });
});

describe('formatters follow the resolved locale', () => {
  const at = Date.UTC(2026, 10, 2); // 2 Nov 2026
  it('en: English words and separators', () => {
    const { t, formatLocale } = createI18n({ locale: 'en-US' });
    const f = makeFormatters(formatLocale, 'UTC', t);
    expect(f.price(1234.5, 2)).toBe('1,234.50');
    expect(f.pct(-1.5)).toBe('−1.50%');
    expect(f.pp(2)).toBe('+2.00 pp');
    expect(f.volume(null)).toBe('n/a');
    expect(f.date(at)).toBe('Nov 2, 2026');
    expect(f.barTime(at, '1week')).toMatch(/^Week of /);
  });
  it('ru: Russian words and separators', () => {
    const { t, formatLocale } = createI18n({ locale: 'ru-RU' });
    const f = makeFormatters(formatLocale, 'UTC', t);
    expect(nbsp(f.price(1234.5, 2))).toBe('1 234,50');
    expect(f.pp(2)).toBe('+2,00 п.п.');
    expect(f.volume(null)).toBe('н/д');
    expect(nbsp(f.date(at))).toMatch(/^2 нояб\.? 2026/);
    expect(f.barTime(at, '1week')).toMatch(/^Неделя с /);
  });
  it('en-GB keeps English words with British date order', () => {
    const { t, formatLocale } = createI18n({ browserLanguages: ['en-GB'] });
    expect(makeFormatters(formatLocale, 'UTC', t).date(at)).toBe('2 Nov 2026');
  });
});
