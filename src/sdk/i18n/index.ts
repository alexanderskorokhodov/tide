/**
 * Tide UI localization (ADR-0016).
 *
 * - Catalogs: `en` (default, complete — the source of keys) and `ru`. An integrator can override
 *   any key, or add a whole language, through `TideOptions.messages`.
 * - Locale: `TideOptions.locale` = 'auto' (default) or a BCP 47 tag ('ru', 'en-GB', 'de-DE'…).
 *   'auto' takes the first of the browser's preferred languages that has a catalog; none → English.
 * - Formatting (numbers, %, dates, axis ticks) uses the resolved tag, so 'en-GB' keeps English
 *   words with British dates. An explicit tag without a catalog ('de-DE') keeps its formatting and falls
 *   back to English words; in 'auto' mode with no matching catalog everything is English.
 *
 * Pure functions: the browser language list is passed in by the composition root (src/platform/locale.ts).
 */
import { en, type MessageKey } from './en';
import { ru } from './ru';
import type { Catalog, Message, MessageHelpers, MessageParams } from './types';

export type { Catalog, Message, MessageHelpers, MessageParams } from './types';
export type { MessageKey } from './en';

export const DEFAULT_LANGUAGE = 'en';

/** Built-in catalogs by language subtag. */
export const BUILTIN_CATALOGS: Readonly<Record<string, Catalog>> = { en, ru };

export interface ResolvedLocale {
  /** Catalog language actually used for words ('en', 'ru', or an integrator's language). */
  language: string;
  /** BCP 47 tag used for Intl number/date formatting. */
  formatLocale: string;
  /** How the choice was made. */
  source: 'option' | 'browser' | 'default';
}

function canonical(tag: string): string | null {
  try {
    return Intl.getCanonicalLocales(tag)[0] ?? null;
  } catch {
    return null;
  }
}

/** Catalog language for a tag: exact tag ('pt-BR') first, then its language subtag ('pt'). */
function catalogFor(tag: string, available: ReadonlySet<string>): string | null {
  const lower = tag.toLowerCase();
  for (const a of available) if (a.toLowerCase() === lower) return a;
  const lang = lower.split('-')[0];
  for (const a of available) if (a.toLowerCase() === lang) return a;
  return null;
}

/**
 * Resolve the UI language and the formatting locale.
 * @param preference `TideOptions.locale`: undefined / '' / 'auto' = from the browser.
 * @param browserLanguages `navigator.languages` (most preferred first), or [] outside a browser.
 * @param available languages that have a catalog.
 */
export function resolveLocale(
  preference: string | undefined,
  browserLanguages: readonly string[],
  available: Iterable<string> = Object.keys(BUILTIN_CATALOGS),
): ResolvedLocale {
  const have = new Set(available);
  const pref = preference?.trim();
  if (pref && pref.toLowerCase() !== 'auto') {
    const tag = canonical(pref);
    if (tag) {
      const language = catalogFor(tag, have);
      // an explicit tag keeps its formatting even without a catalog (backward compatible with v0.1 `locale`)
      return { language: language ?? DEFAULT_LANGUAGE, formatLocale: tag, source: 'option' };
    }
  }
  for (const raw of browserLanguages) {
    const tag = raw ? canonical(raw) : null;
    if (!tag) continue;
    const language = catalogFor(tag, have);
    if (language) return { language, formatLocale: tag, source: 'browser' };
  }
  return { language: DEFAULT_LANGUAGE, formatLocale: DEFAULT_LANGUAGE, source: 'default' };
}

export type Translate = (key: MessageKey | (string & {}), params?: MessageParams) => string;

export interface I18n extends ResolvedLocale {
  t: Translate;
  /** True when the key exists in the active catalog chain (override → language → English). */
  has(key: string): boolean;
}

export interface I18nOptions {
  /** `TideOptions.locale`. */
  locale?: string;
  /** `TideOptions.messages`: per-language overrides or extra catalogs. */
  messages?: Readonly<Record<string, Catalog>>;
  /** Browser languages, most preferred first. */
  browserLanguages?: readonly string[];
}

const PLACEHOLDER = /\{(\w+)\}/g;

function render(m: Message, params: MessageParams, helpers: MessageHelpers): string {
  if (typeof m === 'function') return m(params, helpers);
  return m.replace(PLACEHOLDER, (all, name: string) => (name in params ? String(params[name]) : all));
}

/** Build the translator for one Tide instance. Missing keys fall back to English, then to the key itself. */
export function createI18n(opts: I18nOptions = {}): I18n {
  const extra = opts.messages ?? {};
  const languages = new Set([...Object.keys(BUILTIN_CATALOGS), ...Object.keys(extra)]);
  const resolved = resolveLocale(opts.locale, opts.browserLanguages ?? [], languages);
  const lang = resolved.language;
  // lookup chain: integrator override for the language → built-in language → integrator 'en' → built-in 'en'
  const chain: Catalog[] = [extra[lang], BUILTIN_CATALOGS[lang], lang === DEFAULT_LANGUAGE ? undefined : extra[DEFAULT_LANGUAGE], en].filter(
    (c): c is Catalog => !!c,
  );
  let rules: Intl.PluralRules;
  try {
    rules = new Intl.PluralRules(lang);
  } catch {
    rules = new Intl.PluralRules(DEFAULT_LANGUAGE);
  }
  const helpers: MessageHelpers = { plural: (n, forms) => forms[rules.select(n)] ?? forms.other };
  const lookup = (key: string): Message | undefined => {
    for (const c of chain) {
      const m = Object.prototype.hasOwnProperty.call(c, key) ? c[key] : undefined;
      if (m !== undefined) return m;
    }
    return undefined;
  };
  const t: Translate = (key, params = {}) => {
    const m = lookup(key);
    return m === undefined ? key : render(m, params, helpers);
  };
  return { ...resolved, t, has: (key) => lookup(key) !== undefined };
}
