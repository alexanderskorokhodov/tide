/**
 * UI strings of the semantic data status, the manual price scale and the on-demand
 * "how it is computed" blocks (ADR-0017). Spread into the en/ru catalogs (src/sdk/i18n);
 * keys are prefixed `dataStatus.`, `priceScale.` and `disclose.`. Integrators rename any of
 * them through `TideOptions.messages`. No transport names, counters, credits or provider codes.
 */
import type { Message, MessageParams as P } from './i18n/types';

const asOf = (p: P, word: string) => (p.asOf ? ` · ${word} ${p.asOf}` : '');

export const disclosureEn = {
  // ---- headline (one per MarketDataStatusKind)
  'dataStatus.loading': 'Loading…',
  'dataStatus.connecting': (p: P) => `Connecting…${asOf(p, 'data as of')}`,
  'dataStatus.live': (p: P) => `Live${p.asOf ? ` · ${p.asOf}` : ''}`,
  'dataStatus.delayed': (p: P) => `Delayed${asOf(p, 'data as of')}`,
  'dataStatus.closed': (p: P) => `Market closed${asOf(p, 'last data')}`,
  'dataStatus.reconnecting': (p: P) => `Reconnecting…${asOf(p, 'data as of')}`,
  'dataStatus.offline': (p: P) => `Offline${asOf(p, 'data as of')}`,
  'dataStatus.partial': (p: P) => `Partial data${asOf(p, 'as of')}`,
  'dataStatus.unavailable': 'Data unavailable',
  'dataStatus.host': 'Application data',
  // ---- details on hover / focus (why, and what it means for the numbers on screen)
  'dataStatus.why.live': 'Prices arrive from the live stream.',
  'dataStatus.why.closed': 'The exchange session is closed; the chart shows the last available data.',
  'dataStatus.why.connecting': 'Waiting for the first live price; the chart shows loaded history.',
  'dataStatus.why.offline': 'The connection to the data source is lost. Loaded data stay on screen; no new candles are invented.',
  'dataStatus.why.reconnecting': 'Restoring the connection. Loaded data stay on screen; missed bars are filled from history afterwards.',
  'dataStatus.why.unavailable': 'The data source returned no data for this instrument.',
  'dataStatus.why.host': 'Prices are supplied by the host application.',
  'dataStatus.why.loading': 'Loading data from the source.',
  'dataStatus.why.cached': 'Previously loaded data are shown while fresh data load.',
  'dataStatus.why.no-stream': 'The source does not deliver real-time prices here; the chart shows the latest loaded history.',
  'dataStatus.why.no-recent-updates': 'No new prices for a while although the market is open.',
  'dataStatus.why.reconcile-failed': 'Streamed bars could not be confirmed against official history; some bars may be missing.',
  'dataStatus.why.forming': 'The last candle is still forming from live prices.',
  'dataStatus.why.reconciling': 'Confirming recent candles against official history.',
  'dataStatus.asOfLabel': 'Data as of {asOf}',
  // ---- manual price scale
  'priceScale.auto': 'Auto',
  'priceScale.autoTitle': 'Fit prices automatically (double-click the price axis)',
  'priceScale.axisHint': 'Drag the price axis up or down to stretch or compress prices',
  // ---- on-demand methodology
  'disclose.how': 'How it is computed',
  'compare.summary': 'Change in % from the pinned base; differences are in percentage points.',
  // ---- notices
  'notice.liveUnavailable': '{symbol}: real-time updates are unavailable; the chart shows loaded history.',
} satisfies Record<string, Message>;

const asOfRu = (p: P, word: string) => (p.asOf ? ` · ${word} ${p.asOf}` : '');

export const disclosureRu: Record<keyof typeof disclosureEn, Message> = {
  'dataStatus.loading': 'Загрузка…',
  'dataStatus.connecting': (p: P) => `Подключение…${asOfRu(p, 'данные на')}`,
  'dataStatus.live': (p: P) => `В реальном времени${p.asOf ? ` · ${p.asOf}` : ''}`,
  'dataStatus.delayed': (p: P) => `С задержкой${asOfRu(p, 'данные на')}`,
  'dataStatus.closed': (p: P) => `Рынок закрыт${asOfRu(p, 'данные на')}`,
  'dataStatus.reconnecting': (p: P) => `Переподключение…${asOfRu(p, 'данные на')}`,
  'dataStatus.offline': (p: P) => `Нет соединения${asOfRu(p, 'данные на')}`,
  'dataStatus.partial': (p: P) => `Неполные данные${asOfRu(p, 'на')}`,
  'dataStatus.unavailable': 'Данные недоступны',
  'dataStatus.host': 'Данные приложения',
  'dataStatus.why.live': 'Котировки приходят из потока в реальном времени.',
  'dataStatus.why.closed': 'Торговая сессия закрыта; на графике последние доступные данные.',
  'dataStatus.why.connecting': 'Ждём первую котировку из потока; на графике загруженная история.',
  'dataStatus.why.offline': 'Соединение с источником потеряно. Загруженные данные остаются на графике; новые свечи не придумываются.',
  'dataStatus.why.reconnecting': 'Восстанавливаем соединение. Загруженные данные остаются на графике; пропущенные бары потом дополнятся из истории.',
  'dataStatus.why.unavailable': 'Источник не вернул данные по этому инструменту.',
  'dataStatus.why.host': 'Котировки передаёт приложение, в которое встроен график.',
  'dataStatus.why.loading': 'Загружаем данные из источника.',
  'dataStatus.why.cached': 'Показаны ранее загруженные данные, свежие загружаются.',
  'dataStatus.why.no-stream': 'Источник не передаёт здесь котировки в реальном времени; на графике последняя загруженная история.',
  'dataStatus.why.no-recent-updates': 'Котировки давно не обновлялись, хотя рынок открыт.',
  'dataStatus.why.reconcile-failed': 'Не удалось сверить бары из потока с официальной историей; часть баров может отсутствовать.',
  'dataStatus.why.forming': 'Последняя свеча ещё формируется из потока цен.',
  'dataStatus.why.reconciling': 'Сверяем последние свечи с официальной историей.',
  'dataStatus.asOfLabel': 'Данные на {asOf}',
  'priceScale.auto': 'Авто',
  'priceScale.autoTitle': 'Подбирать масштаб цен автоматически (двойной клик по шкале цен)',
  'priceScale.axisHint': 'Потяните шкалу цен вверх или вниз, чтобы растянуть или сжать график',
  'disclose.how': 'Как считается',
  'compare.summary': 'Изменение в % от закреплённой базы; разница — в процентных пунктах.',
  'notice.liveUnavailable': '{symbol}: обновления в реальном времени недоступны; на графике загруженная история.',
};
