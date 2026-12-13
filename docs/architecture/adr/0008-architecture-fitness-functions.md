# ADR-0008 · Архитектура как исполняемая приёмка: собственный checker на TypeScript Compiler API

- Статус: **Proposed** · 2026-12-13
- Требование: ТЗ §12.1 (static test on resolved imports, cycles, negative fixture, domain ES-only), контракт §15.4 («small import checker», «no new dependencies just to implement DDD»)

## Решение
1. `tests/architecture/checker.ts` использует уже установленный `typescript`: `ts.createProgram` + `ts.resolveModuleName` с реальными `compilerOptions` (включая `paths`). Обходит `ImportDeclaration` (в т.ч. `import type`), `ExportDeclaration` с `moduleSpecifier`, `ImportTypeNode`, `CallExpression` `import()`/`require()`.
2. Правила читаются из `docs/architecture/boundaries.json` (одна правда для документа и теста). Проверки R-01…R-14 из [04-dependency-rules](../04-dependency-rules.md); неразрешимый импорт = нарушение.
3. Циклы — Tarjan SCC на графе файлов и модулей.
4. Запреты globals — AST-скан идентификаторов в domain/application/contracts/render-model + отдельный `tsconfig.domain.json` (`lib: ["ES2022"]`, `types: []`).
5. Negative fixtures в `tests/architecture/fixtures/violations/` — каждый обязан дать ожидаемый `ruleId`; если checker их пропускает, `test:architecture` падает.
6. Browser-граф: обход от `browserEntries`; достижимость `server/**` или `node:*` = нарушение; дополнительно проверка собранного бандла на отсутствие `server/` и имени env-переменной ключа.
7. Ослаблять правила ради зелёного прогона запрещено; исключения — только записью в `boundaries.json` с ссылкой на ADR.

## Альтернативы
- dependency-cruiser / eslint-plugin-boundaries — зрелые, но новая зависимость ради DDD (контракт запрещает «just to implement DDD»), и всё равно нужен TS-резолв.
- grep по путям — не ловит alias, re-export, dynamic import (ТЗ прямо требует).

## Цена
~300–400 строк checker'а и его собственные тесты.

## Критерий провала
Хотя бы один negative fixture проходит без нарушения; или checker проходит при удалении `boundaries.json` (должен падать).
