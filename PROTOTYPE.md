# Tide · Local Prototype v0.1

Локальный прототип библиотеки графиков Tide: собственный движок на Canvas 2D, Fixed Anchor Compare,
Event Compare для earnings, Overview & Detail, Research Continuity, Fixture Mode с реплеем и
опциональный режим Twelve Data. Задача хакатона — в [README.md](README.md); архитектурные решения —
в [docs/architecture/](docs/architecture/README.md).

> Все данные в Fixture Mode синтетические и помечены **Demo Data** постоянно. Это не котировки.

## Запуск

Нужен Node.js 20+ (проверено на 25.8).

```bash
npm install
npm run dev          # http://127.0.0.1:5173/  (только loopback, strictPort)
```

- `/` — playground: хост-страница с выбором источника, Dev panel (диагностика и инъекция сбоев отделены от продукта).
- `/harness.html` — ручная интеграция на чистом JS: `setHistory` + `pushLiveUpdate` без dataSource.

Проверки:

```bash
npm run typecheck          # tsc для всего + отдельный ES-only проект для src/core (без DOM/Node типов)
npm test                   # vitest, 98 тестов
npm run test:tz            # те же тесты в TZ=Asia/Tokyo и TZ=America/Los_Angeles
npm run test:architecture  # правила импортов между слоями, отсутствие DOM в core, ключа в браузерном коде
npm run build              # typecheck + vite build в dist/
npm run check              # typecheck + test + build
```

### Режим Twelve Data (опционально)

Ключ живёт только в окружении локального сервера: создайте `.env.local` с `TWELVE_DATA_API_KEY=…`
(файл в `.gitignore`) и перезапустите `npm run dev`. Браузер ходит только в `/api/td/*`
(Vite-middleware в `server/twelveDataAdapter.ts`); ключ не попадает во фронтенд, localStorage,
исходники и логи (ответы провайдера очищаются от ключа). Без ключа источник в селекторе честно
показывает «недоступен».

## Сценарии для ручной проверки

1. **Live + no idle redraw.** Fixture, `DEMO-A`, 1m: последняя свеча «формируется» из тиков реплея
   (сессия 2026-12-11 с 13:00 ET). Dev panel → Pause: счётчик renders перестаёт расти.
2. **Fixed Anchor Compare.** Compare → DEMO-B → клик по свече (или `A`). Pan/zoom/resize не меняют
   значения в легенде для того же бара; база меняется только явным действием.
3. **Смена таймфрейма с базой.** 1D → 1H: база на close дня представима, если есть бар, закрывающийся
   ровно в этот момент; иначе — объяснение и «Вернуться на 1D», без тихого пересчёта.
4. **Events.** Кнопка Events (или `E`), `[`/`]` — к событию, `Enter` — карточка с выравниванием
   −1/0 по BMO/AMC, «Compare with previous events» → панель реакций (окно −10…+20, добавить/убрать,
   «на графике»). Включены Good Friday (2026-04-02 AMC → 0 = 6 апр.), пятничный AMC, unknown (исключён).
5. **Research Continuity.** Перезагрузите страницу: инструмент, интервал, вид (в time keys), база,
   сравнение, события и панель восстанавливаются. Dev panel → «corrupt» показывает отказоустойчивое
   восстановление.
6. **Сбои потока.** Dev panel: dup / out-of-order / gap / disconnect / reconnect / fail next history /
   latency. Дубликаты и опоздания не создают баров; пропуск дополняется из истории с уведомлением.
7. **Ресурсы.** Spawn second / destroy: после `destroy()` все счётчики ресурсов = 0, DOM пуст.
8. **Узкий контейнер и темы.** Dev panel → 375 / 768; тема следует `prefers-color-scheme`.

Клавиши (график в фокусе): `← →` свеча, `Shift+← →` сдвиг, `+ −` масштаб, `Home`/`0` к последним,
`B` предыдущий вид, `A` база, `C` Compare, `E` события, `[ ]` события, `Enter`, `?` справка, `Esc`.

## Архитектура

```
playground/ ──► src/sdk/index.ts (createTide — фасад, единственная точка входа)
                    │
   src/sdk/tide.ts  │ оркестратор: восстановление, загрузка, live, сверка, viewport, UI-рендер
   src/sdk/resources.ts — ResourceTracker (listeners/timers/rAF/observers/requests/subscriptions)
                    │
   ┌──────────┬─────┴──────┬─────────────┬───────────────┬──────────┐
 core/      data/       render/      interaction/    persistence/   ui/dom
 (чистый   (DataSource, (Canvas 2D:  (pointer/wheel/ (versioned     (DOM-
  TS, без   fixtures,    свечи, оси,  pinch/tap)      snapshot в     хелперы)
  DOM)      Twelve Data) EC, overview)               localStorage)
server/twelveDataAdapter.ts — Vite-middleware (REST-прокси + SSE-мост к одному upstream WebSocket)
```

Правила импортов (проверяются `tests/architecture.test.ts`): `core → core`; `data → core, data`;
`persistence → core`; `render → core`; `interaction → interaction`; `sdk → всё`;
playground импортирует только `src/sdk/index`. `src/core` дополнительно компилируется с
`lib: ES2022, types: []`, т. е. без DOM и Node.

Ключевые решения:

- **Индексная шкала времени** (`core/timeScale.ts`): неторговое время не занимает места; viewport
  сохраняется в time keys, не в индексах. Intraday `t` — UTC-ms открытия бара; дневные/недельные —
  ключ биржевой даты `Date.UTC(y,m,d)`.
- **SessionCalendar** (`core/calendar.ts`) приходит от источника: праздники, сокращённые дни, IANA tz.
- **SeriesStore** (`core/series.ts`): идемпотентное слияние истории; official заменяет provisional и
  не понижается; опоздавшие тики не откатывают close; дубликаты игнорируются; тик в official-бар →
  сверка; скачок бакета → запрос истории на пропуск.
- **Fixed Anchor** (`core/normalize.ts`): база = close-instant; `pct = 100·(P−P0)/P0`; спред в п.п.;
  общая база без неявного сдвига (maxBack = 0), ближайшая более ранняя — только кнопкой.
- **Event alignment** (`core/events.ts`): BMO/AMC/DMH, выходные и праздники; unknown исключается;
  отсутствующие сессии — `null`, а не интерполяция.
- **Data runtime**: счётчик поколений отбрасывает устаревшие ответы; AbortController на запрос;
  дебаунс-сверка `[from, now]`; transport и data state — две независимые оси.
- **Рендер**: два canvas (база + overlay для перекрестия), rAF только по dirty-флагам, DPR через
  `matchMedia`.

## Фактические результаты проверок (2026-12-13)

| Проверка | Результат |
|---|---|
| `npm run typecheck` | ✅ без ошибок (включая ES-only проект core) |
| `npm test` | ✅ 98/98 (core 18, events 12, data 12, golden 26, architecture 30) |
| `npm run test:tz` | ✅ 98/98 в Asia/Tokyo и America/Los_Angeles |
| `npm run build` | ✅ `dist/`, SDK-бандл 117 kB (37 kB gzip) |
| Браузер, live 1m | ✅ бары растут из потока; на паузе 0 перерисовок за 3 с |
| Fixed Anchor при zoom/pan/resize | ✅ значения для того же бара не меняются, одно `anchorChange` |
| Таймфрейм с базой (1D→1H/1W) | ✅ представимо → проценты; нет → объяснение и действие |
| Events / Event Compare | ✅ карточка, панель, окно, добавление/удаление, переход на график |
| Перезагрузка | ✅ снимок до/после совпадает по всем полям |
| Быстрая смена инструментов | ✅ 4 устаревших ответа отброшены, одна подписка источника |
| dup / out-of-order / gap / reconnect | ✅ без лишних баров; пропуск дополнен с уведомлением |
| destroy, вторая инстанция | ✅ все ресурсы = 0, DOM пуст, повторный mount работает |
| 375 px, тёмная тема, клавиатура | ✅ |
| Harness (vanilla JS) | ✅ setHistory/pushLiveUpdate/dup/late/anchor/snapshot/destroy |
| Консоль браузера | ✅ без ошибок |
| Twelve Data (живой API) | ✅ AAPL/MSFT 1D и 1m, `/earnings` (AMC 2 нояб. → реакция 3 нояб.), Fixed Anchor AAPL vs MSFT от 1 сент. = +4,16% (сверено с сырым ответом API), выходные → «Сессия закрыта» без ложного «формируется», поток BTC/USD обновляет последнюю свечу; ключ не найден в `src/`, `playground/`, `server/`, `dist/` |

Ошибки, найденные и исправленные во время браузерной проверки: закреплённое перекрестие уходило
на другой бар после ленивой подгрузки истории; подписи базы на intraday показывали открытие бара,
а не close; сообщение «нет общей базы» не называло основной ряд; `setSeries('X')` без объекта
создавал подписку на `undefined` (теперь `TypeError`); переход к событию не выделял его свечу.
На живом Twelve Data: dev-сервер падал, когда событие старого upstream-WebSocket обнуляло
ссылку на новый (теперь каждый обработчик работает со своим сокетом); демо-сравнение (DEMO-B)
переносилось в живой источник (теперь снимок хранится отдельно для каждого источника, а неизвестные
источнику символы снимаются с уведомлением); дневная свеча закрытой сессии помечалась
«формируется»; подписи времени не меняли часовой пояс при смене инструмента; для крипты
запрашивались earnings.

## Ограничения

- Fixture Mode: синтетика, демо-календарь XNYS 2024–2026, intraday только за последние 30 сессий.
- Twelve Data: проверен на живом API 2026-12-13 (воскресенье) — поток акций в выходные не
  проверить, проверен на BTC/USD. WebSocket даёт цены, а не OHLC: бары строятся как provisional и
  сверяются по REST. Бесплатный тариф ограничен ~8 запросами/мин — при быстрой смене инструментов
  возможна ошибка лимита (показывается как уведомление). Календарь XNYS для живых акций —
  приближённый (праздники 2024–2026).
- `Intl` всё ещё используется в `core/time.ts` и `core/timeTicks.ts` (портируемость ядра на Flutter
  потребует передавать календарь с готовыми UTC-границами сессий).
- Ценовая доходность, не total return; нет корпоративных действий, валютной конвертации, автопобора бенчмарка.
- Одна панель цены; нет рисования, индикаторов, логарифмической шкалы.
- Доступность: клавиатура и `aria-live` есть, полноценной проверки скринридером не было.

## Оставшиеся вопросы (из docs/architecture/06-gap-analysis.md)

Приняты: G5 (commonBase без неявного сдвига, предложение — кнопкой), golden-векторы как тесты,
архитектурный тест импортов, ES-only typecheck ядра. Отложены: G2 (раскладка `domain/*` по
контекстам), G3 (branded time types), G4/G8 (убрать `Intl` из ядра), G6 (`SeriesKey`),
G7 (finality и coverage как модель), G9/G10. Открыто для владельца: отклонять ли сравнение рядов
в разных валютах.
