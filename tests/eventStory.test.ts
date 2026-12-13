import { describe, expect, it } from 'vitest';
import { SessionCalendar } from '../src/core/calendar';
import { dateKey } from '../src/core/time';
import type { Bar, MarketEvent } from '../src/core/types';
import { XNYS } from '../src/data/calendars';
import { ianaZone } from '../src/platform/zone';
import { describeEvent } from '../src/sdk/eventStory';
import { makeFormatters } from '../src/sdk/format';
import { createI18n } from '../src/sdk/i18n';

const cal = new SessionCalendar(XNYS, ianaZone(XNYS.timezone));
const { t } = createI18n({ locale: 'ru-RU' });
const fmt = makeFormatters('ru-RU', 'America/New_York', t);
const bar = (d: string, o: number, c: number): Bar => ({ t: dateKey(d), o, h: Math.max(o, c), l: Math.min(o, c), c, v: 1 });
const ctx = (daily: Bar[], loaded = true) => ({ name: 'Apple Inc.', daily, dailyLoaded: loaded, cal, fmt, t, priceDecimals: 2 });
const ev = (over: Partial<MarketEvent> = {}): MarketEvent => ({
  id: 'e',
  symbol: 'AAPL',
  type: 'earnings',
  date: '2026-11-02',
  timing: 'amc',
  source: 'Twelve Data /earnings',
  figures: { epsActual: 2.1, epsEstimate: 1.98, currency: 'USD' },
  ...over,
});
const nbsp = (s: string | null) => (s ?? '').replace(/[  ]/g, ' ');

describe('event description', () => {
  // AMC on Mon 2 Nov → base = close 2 Nov (200), reaction Tue 3 Nov: open 210 (+5%), close 204 (+2%)
  const daily = [bar('2026-11-02', 199, 200), bar('2026-11-03', 210, 204), bar('2026-11-04', 204, 205), bar('2026-11-05', 205, 206), bar('2026-11-06', 206, 202)];

  it('says what was published, with numbers and the comparison to the estimate', () => {
    const s = describeEvent(ev(), ctx(daily));
    expect(s.title).toBe('Квартальный отчёт Apple Inc.');
    expect(nbsp(s.when)).toMatch(/2 нояб\.? 2026.*после закрытия торгов/);
    expect(nbsp(s.what)).toBe('Прибыль на акцию (EPS) — 2,10 $ при прогнозе аналитиков 1,98 $: выше прогноза на 0,12 $ (+6,06%).');
    expect(s.figures.map((f) => nbsp(f.value))).toEqual(['2,10 $', '1,98 $', '+0,12 $ (+6,06%)']);
    expect(s.figures[2].tone).toBe('up');
  });

  it('describes the reaction session: base close, gap, close, and the next sessions', () => {
    const s = describeEvent(ev(), ctx(daily));
    const r = nbsp(s.reaction);
    expect(r).toContain('после закрытия 2 нояб.');
    expect(r).toContain('200,00 $');
    expect(r).toContain('открылась на 210,00 $ (гэп вверх +5,00%)');
    expect(r).toContain('закрылась на 204,00 $ — +2,00% к закрытию до отчёта');
    expect(r).toContain('часть утреннего роста к закрытию ушла');
    expect(nbsp(s.after)).toBe('Через 3 сессии (6 нояб.) — +1,00% к закрытию до отчёта.');
    expect(nbsp(s.short)).toContain('EPS 2,10 $ vs прогноз 1,98 $ (выше, +6,06%)');
  });

  it('BMO uses the previous close as the base', () => {
    const s = describeEvent(ev({ date: '2026-11-03', timing: 'bmo' }), ctx(daily));
    expect(nbsp(s.reaction)).toContain('до открытия 3 нояб., поэтому база — закрытие предыдущей сессии: 200,00 $');
  });

  it('is honest when figures, timing, prices or the reaction session are missing', () => {
    expect(describeEvent(ev({ figures: { epsActual: null, epsEstimate: 2.4, currency: 'USD' } }), ctx(daily)).what).toMatch(/ещё не опубликованы.*2,40/);
    expect(describeEvent(ev({ figures: undefined }), ctx(daily)).what).toBeNull();
    expect(describeEvent(ev({ timing: 'unknown' }), ctx(daily)).reaction).toMatch(/не считаем/);
    expect(describeEvent(ev(), ctx([], false)).reaction).toMatch(/загружаются/);
    expect(describeEvent(ev({ date: '2026-11-06' }), ctx(daily)).reaction).toMatch(/ещё не прошла/);
    const miss = describeEvent(ev({ figures: { epsActual: 1.9, epsEstimate: 1.98, currency: 'USD' } }), ctx(daily));
    expect(nbsp(miss.what)).toContain('ниже прогноза на 0,08 $ (−4,04%)');
    expect(miss.figures[2].tone).toBe('down');
  });
});
