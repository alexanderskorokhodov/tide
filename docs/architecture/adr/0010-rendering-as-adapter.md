# ADR-0010 · Рендеринг как адаптер: RenderModel (чистый) → Canvas (тупой)

- Статус: **Proposed** · 2026-12-13
- Требование: ТЗ §6 (нет idle-перерисовки, Retina, separation), §14 (различимость не только цветом); контракт §4 (renderer получает примитивы), §15.3 («Canvas can draw render primitives/labels, not compute financial meanings»)

## Решение
1. `presentation/render-model` — чистые функции: `(ChartView, scales, SeriesReadModel | ReturnSeries[], themeTokens, textMetrics) → PlotPrimitive[]` по слоям (grid/axes, series, markers, overlay-crosshair). Без DOM; переносимо (Flutter `CustomPainter` рисует те же примитивы).
2. `adapters/browser/canvas` только рисует примитивы с учётом `devicePixelRatio`; измерение текста — через порт `TextMetricsPort` (Canvas `measureText` в браузере).
3. Инвалидация по слоям: данные/оси vs hover-overlay; рендер только по `requestFrame` при грязном флаге; в покое — 0 кадров (diagnostics считает отрисовки).
4. Тема: CSS custom properties → нормализованные токены один раз на смену темы, не на кадр.
5. Сравниваемые ряды различаются stroke-стилем + формой маркера + подписью, не только цветом.

## Альтернативы
- Рисование прямо из доменных объектов в Canvas — быстрее написать, но переносит финансовый смысл в renderer и ломает портируемость.
- Retained scene graph/WebGL — не нужно для объёмов v0.1.

## Критерий провала
В `adapters/browser` или `presentation/ui` обнаружено вычисление доходности/базы (R-14); или в покое > 0 кадров за 5 с (diagnostics).
