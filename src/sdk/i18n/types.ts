/**
 * Message catalog types (ADR-0016). Catalogs are SDK-only: the domain returns codes and numbers,
 * the SDK turns them into words through `t(key, params)`.
 */

/** Values substituted into `{name}` placeholders. */
export type MessageParams = Readonly<Record<string, string | number>>;

/** Helpers handed to function messages, bound to the catalog's language. */
export interface MessageHelpers {
  /** CLDR plural category of `n` for the catalog language: picks `forms[category] ?? forms.other`. */
  plural(n: number, forms: Partial<Record<Intl.LDMLPluralRule, string>> & { other: string }): string;
}

/**
 * A message: a string with `{name}` placeholders, or a function for wording that depends on the
 * values (plurals, optional clauses). Functions receive the same params object.
 */
export type Message = string | ((p: MessageParams, h: MessageHelpers) => string);

/** A catalog: message key → message. Extra and override catalogs may be partial. */
export type Catalog = Readonly<Partial<Record<string, Message>>>;
