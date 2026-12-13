/**
 * Shared kernel of Tide Extensions. Only stable primitives: Result, Diagnostic, numeric guards.
 * No DOM, Node, network, storage or clock access (see tsconfig.domain.json).
 */

export type Result<T, E = Diagnostic> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

export function ok<T>(value: T): { ok: true; value: T } {
  return { ok: true, value };
}

export function err<E>(error: E): { ok: false; error: E } {
  return { ok: false, error };
}

export type Severity = 'error' | 'warning' | 'info';

/**
 * A machine-readable finding. `code` is stable (UPPER_SNAKE) and meant for tests/hosts;
 * `message` is human-readable English. `path` is a JSON pointer-like dotted path for
 * structured input; `line`/`column` are 1-based for text input.
 */
export interface Diagnostic {
  readonly severity: Severity;
  readonly code: string;
  readonly message: string;
  readonly path?: string;
  readonly line?: number;
  readonly column?: number;
}

export function diag(severity: Severity, code: string, message: string, at?: { path?: string; line?: number; column?: number }): Diagnostic {
  const d: { severity: Severity; code: string; message: string; path?: string; line?: number; column?: number } = { severity, code, message };
  if (at?.path !== undefined) d.path = at.path;
  if (at?.line !== undefined) d.line = at.line;
  if (at?.column !== undefined) d.column = at.column;
  return d;
}

export function hasErrors(diagnostics: readonly Diagnostic[]): boolean {
  return diagnostics.some((d) => d.severity === 'error');
}

export function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

export function isInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** UTF-8 byte length without TextEncoder (not part of the ES-only domain lib). */
export function utf8ByteLength(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/** Keys that can mutate prototypes when naively merged. Rejected everywhere in untrusted input. */
export const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
