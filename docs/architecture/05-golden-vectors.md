# 05 · Golden vectors (language-neutral)

Статус: **PROPOSED**, ожидаемые значения посчитаны вручную / точной рациональной арифметикой, **независимо от реализации** (контракт §15.4). Все данные — Demo Data (`synthetic: true`). Файлы: [`golden/`](golden/). Тесты загружают JSON и сравнивают с допуском `1e-9` (абсолютный, в единицах `%`/`pp`).

Назначение: один и тот же набор JSON служит спецификацией для TypeScript сейчас и для Dart/Flutter позже. Реализация не может «подогнать» ожидания: менять expected значения — только через ревью этого документа.

| Файл | Кейсы | Инварианты |
|---|---|---|
| [`calendar-xtst-2026q4.json`](golden/calendar-xtst-2026q4.json) | Явный тестовый календарь `XTST` (America/New_York, 09:30–16:00): выходные, праздники 2026-11-26 и 2026-12-25, early close 2026-11-27 и 2026-12-24 (13:00 ET), переход DST 2026-11-01 | вход для MD/RC; **не** авторитетный календарь биржи |
| [`market-data.json`](golden/market-data.json) | GV-MD-01…06: дубликат snapshot, provisional→final, observations в одном бакете (late/duplicate/tie), stale observation, gap vs holiday, отклонение невалидных баров | INV-MD-1…10 |
| [`charting.json`](golden/charting.json) | GV-CH-01…03: zoom под курсором, resize, prepend | INV-CH-2…4 |
| [`research-anchor.json`](golden/research-anchor.json) | GV-RC-01…07: нормализация и pp, MET-001 пример, невалидные базы, инвариантность при навигации, common base без будущего, смена timeframe, валидация наборов сравнения | INV-RC-1…8 |
| [`research-events.json`](golden/research-events.json) | GV-EV-01…10: BMO/AMC/DMH, суббота, праздник, early close, DST, unknown, вне календаря, пропущенный бар, отсутствующая база | INV-RC-9…11 |
| [`persistence.json`](golden/persistence.json) | GV-PS-01…05: round trip, corrupt/incompatible/invalid/blocked/quota, приоритет host intent, изоляция экземпляров, отсутствие записи на hover/tick | INV-RC-13, ADR-0007 |
| [`adapter-swap.json`](golden/adapter-swap.json) | GV-AD-01…03: fixture vs provider-shaped stub дают одинаковые доменные бары; перевод earnings `time` в `EventTiming`; поздний ответ старой генерации отбрасывается | ADR-0002, ADR-0009 |

## Ключевые ожидаемые значения (для быстрой сверки глазами)

- **Fixed anchor (GV-RC-01)**: база 2026-12-07, A = 100, B = 50. A: `0, +10, −1, +4.5 %`; B: `0, +2, +10, −2 %`; разность: `0, +8, −11, +6.5 pp`.
- **Common base со сдвигом (GV-RC-04)**: у B нет бара 2026-12-07. При `maxLookbackSlots = 0` → `no_common_base` с подсказкой 2026-12-04 (никогда 2026-12-08). При `= 1` → база 2026-12-04 (A 95, B 40): A 12-08 = 300/19 ≈ 15.789473684210526 %, B = 27.5 %.
- **Timeframe (GV-RC-05)**: daily anchor 2026-12-08 → 1h = `exact` (close в 21:00Z = 110). Intraday anchor 11:30 ET → 1day = `coarsened`, подсказка 2026-12-07, **не применяется** без подтверждения.
- **Events**: BMO пн 11-30 → база пт 11-27, реакция 11-30. AMC ср 11-25 → реакция пт 11-27 (11-26 праздник). AMC пт 12-11 → пн 12-14. BMO сб 12-12 → база 12-11, реакция 12-14. DMH вт 12-08 → база 12-07, `mixedSession`. AMC пт 10-30 → пн 11-02, open сдвигается 13:30Z → 14:30Z. AMC чт 12-24 → пн 12-28.
- **Траектория с пропуском (GV-EV-09)**: база 200 → `k: −1…3 = 0, +5, null, −5, +2.5 %`.
- **Observations (GV-MD-03)**: бакет 1min 2026-12-08T15:00Z → `O 100, H 102, L 99, C 102, V null, provisional`; исходы `opened, updated, updated, duplicateIgnored, updated`.
- **Zoom (GV-CH-01)**: окно `K50 + 0.0, span 50`, ширина 1000, курсор 510 px, ×2 → `K62 + 0.75, span 25`; K75 остаётся на 510 px.

## Что golden-набор **не** покрывает (отдельные тесты)

- UI/браузерное поведение (touch, keyboard, focus, Retina, idle без перерисовки) — browser/integration тесты, они проверяют поведение, а не финансовые формулы.
- Реальный Twelve Data — отдельный gate, только при наличии разрешённого ключа; fixture-результаты не являются доказательством интеграции.
- Производительность и память — измеряются, не предполагаются.
