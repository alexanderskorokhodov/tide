# ADR-0016 · UI localization: message catalogs, automatic locale, English by default

- Status: **Accepted** (owner request, 2026-12-13) · reversible
- Scope: every user-visible string of the widget (toolbar, notices, status bar, legend, popovers, help, event card and story, Event Compare, symbol search, canvas labels) and Intl formatting of numbers, percent, dates and axis ticks. Public option `TideOptions.locale` / `TideOptions.messages`.
- Out of scope: switching language on a running instance (`languagechange`), right-to-left layouts, translating provider content (company names, press-release titles, analyst rating words), engineering pages (`playground/harness.*`, `bench.*`, the `?dev` panel).

## Context
v0.1 hard-coded Russian text across `src/sdk/tide.ts`, `eventStory.ts`, the formatters (`makeFormatters(opts.locale ?? 'ru-RU', …)`), the data adapter and even the domain (`detail` strings of `alignEvent`, `resolveAnchor`, `commonBase`, `matchFeature`). The product must default to English and adapt to the user's browser language, while integrators keep control.

## Decision

### 1. Catalogs live in the SDK composition layer only (`src/sdk/i18n/`)
- `en.ts` is the **default and the source of keys** (`MessageKey = keyof typeof en`). `ru.ts` is typed `Record<MessageKey, Message>`, so a key added to `en` without a Russian translation does not compile; `tests/i18n.test.ts` also checks completeness, placeholder parity and that English has no Cyrillic.
- A message is a string with `{name}` placeholders, or a function `(params, { plural }) => string` for plurals and optional clauses (`plural` uses `Intl.PluralRules` of the catalog language).
- Feature modules may keep their strings in their own object and spread it into both catalogs (`studiesMessages.ts` → `...studiesEn`, `...studiesRu`).
- `createI18n()` builds one translator per Tide instance. Lookup chain: integrator override for the language → built-in language → integrator `en` → built-in `en` → the key itself. A missing translation never throws and never shows `undefined`.

### 2. Locale resolution
`resolveLocale(preference, browserLanguages, available)` is pure; the browser list comes from an adapter, `src/platform/locale.ts` (`navigator.languages` → `navigator.language` → `[]`).
- `locale: 'auto'` (the default, also `undefined`/''): the first browser language whose tag or language subtag has a catalog wins, and its **full tag** drives formatting (`en-GB` → English words, British dates). None → English (`en`).
- An explicit BCP 47 tag ('ru', 'en-GB', 'ru-RU') wins over the browser. A tag without a catalog ('de-DE') keeps its Intl formatting and uses English words — backward compatible with the v0.1 `locale?: string`, which only set formatting. An invalid tag is ignored (auto).
- `messages: { de: {...} }` adds a language that 'auto' and explicit tags can select; `messages: { en: { key: '…' } }` overrides wording.
- The language is fixed for the instance's lifetime; a host that wants to switch recreates the widget (the snapshot restores state). The host page can match its own texts with the exported `detectLocale()`.

### 3. The domain returns codes, not words
Domain and adapters stay catalog-free (ADR-0008 gate: no `Intl`, DOM, `navigator` in `src/core/**`, `src/view/**`). Where a domain result used to carry Russian text, it now carries a machine-readable code next to an **English diagnostic** `detail`:
`Alignment.code` / `noteCode`, `Trajectory.code` (+ `baseDay`), `AnchorResolution.code`, `matchFeature().kind`, `InstrumentMatch.reasonCode`, `EventsResponse.issues[].kind`. The SDK words them (`align.*`, `anchor.*`, `feature.*`, `error.*`). Provider error texts in `twelveDataSource.ts` are English fallbacks; people see `userMessage(kind)`.

### 4. Formatting
`makeFormatters(formatLocale, tz, t)`: Intl for numbers, %, dates and axis ticks with the resolved tag; the few words formatters add ("Week of", "pp", "n/a") come from the catalog. Canvas renderers receive localized labels in the frame (`edgeLabels`, `sessionLabel`) with English defaults, so `src/render/**` holds no catalog.

## Consequences
- English UI out of the box; Russian browsers get Russian automatically; `locale: 'ru'` / `'en'` / `'auto'` work; integrators can override any key or add a language without forking.
- `anchorChange.detail` and `getAnalytics()` details are English/diagnostic or localized per instance — integrators should key logic on codes, never on text.
- CSS must not select by localized attributes (the interval group selector moved from `[aria-label='Интервал свечи']` to `.tide-intervals`).
- New user-visible text = a key in `en.ts` **and** `ru.ts` (compile-time enforced) and `this.t('key', params)`.
