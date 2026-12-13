/**
 * Browser adapter for locale detection (ADR-0016): the user's preferred languages, most preferred
 * first. The SDK composition root passes them to the pure resolver in src/sdk/i18n.
 * Outside a browser (tests, SSR) the list is empty and the UI falls back to English.
 */
export function browserLanguages(): readonly string[] {
  const nav = typeof navigator === 'undefined' ? undefined : navigator;
  if (!nav) return [];
  if (Array.isArray(nav.languages) && nav.languages.length) return nav.languages;
  return nav.language ? [nav.language] : [];
}
