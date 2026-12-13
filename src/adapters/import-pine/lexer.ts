/**
 * Tokenizer for a restricted Pine Script subset. Pure, bounded, never executes anything.
 * Produces NEWLINE tokens only outside brackets; an indented line outside brackets yields an
 * INDENT token so the parser can reject blocks (if/for/functions) explicitly.
 */
import type { Diagnostic } from '../../domain/shared';
import { diag } from '../../domain/shared';

export type TokenKind = 'ident' | 'number' | 'string' | 'color' | 'op' | 'punct' | 'newline' | 'indent' | 'eof';

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  /** For numbers: parsed value; for strings: unescaped value. */
  readonly value?: number | string;
  readonly isInt?: boolean;
  readonly line: number;
  readonly column: number;
}

export interface LexResult {
  readonly tokens: Token[];
  readonly version: number | null;
  readonly versionLine: number | null;
  readonly diagnostics: Diagnostic[];
}

export const PINE_LIMITS = Object.freeze({ maxChars: 20_000, maxLines: 400, maxTokens: 5_000, maxDepth: 16, maxPlots: 8 });

const OPS = ['==', '!=', '<=', '>=', ':=', '=>', '+=', '-=', '*=', '/=', '%=', '=', '+', '-', '*', '/', '%', '<', '>', '?', ':'];
const PUNCT = ['(', ')', ',', '[', ']', '.'];

export function lex(source: string): LexResult {
  const diagnostics: Diagnostic[] = [];
  const tokens: Token[] = [];
  let version: number | null = null;
  let versionLine: number | null = null;
  if (source.length > PINE_LIMITS.maxChars) {
    diagnostics.push(diag('error', 'SCRIPT_TOO_LARGE', `script has ${source.length} characters; limit is ${PINE_LIMITS.maxChars}`));
    return { tokens: [{ kind: 'eof', text: '', line: 1, column: 1 }], version, versionLine, diagnostics };
  }
  const text = source.replace(/\r\n?/g, '\n');
  const lineCount = text.split('\n').length;
  if (lineCount > PINE_LIMITS.maxLines) {
    diagnostics.push(diag('error', 'SCRIPT_TOO_LARGE', `script has ${lineCount} lines; limit is ${PINE_LIMITS.maxLines}`));
    return { tokens: [{ kind: 'eof', text: '', line: 1, column: 1 }], version, versionLine, diagnostics };
  }
  let i = 0;
  let line = 1;
  let col = 1;
  let depth = 0;
  let atLineStart = true;
  const push = (t: Token) => {
    if (tokens.length >= PINE_LIMITS.maxTokens) {
      if (tokens.length === PINE_LIMITS.maxTokens) diagnostics.push(diag('error', 'SCRIPT_TOO_LARGE', `more than ${PINE_LIMITS.maxTokens} tokens`, { line, column: col }));
      tokens.push({ kind: 'eof', text: '', line, column: col });
      return;
    }
    tokens.push(t);
  };
  const lastKind = () => (tokens.length ? tokens[tokens.length - 1].kind : 'newline');

  while (i < text.length && tokens.length <= PINE_LIMITS.maxTokens) {
    const ch = text[i];
    // Line start: detect indentation (outside brackets) before anything else.
    if (atLineStart) {
      atLineStart = false;
      let j = i;
      while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++;
      const restIsBlank = j >= text.length || text[j] === '\n' || text.startsWith('//', j);
      if (j > i && depth === 0 && !restIsBlank) push({ kind: 'indent', text: text.slice(i, j), line, column: col });
      col += j - i;
      i = j;
      continue;
    }
    if (ch === '\n') {
      if (depth === 0 && lastKind() !== 'newline') push({ kind: 'newline', text: '\n', line, column: col });
      i++;
      line++;
      col = 1;
      atLineStart = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      i++;
      col++;
      continue;
    }
    if (text.startsWith('//', i)) {
      const end = text.indexOf('\n', i);
      const comment = text.slice(i, end < 0 ? text.length : end);
      const m = /^\/\/\s*@version\s*=\s*(\d+)\s*$/.exec(comment);
      if (m) {
        if (version !== null) diagnostics.push(diag('error', 'DUPLICATE_VERSION', 'more than one //@version annotation', { line, column: col }));
        version = Number(m[1]);
        versionLine = line;
      }
      col += comment.length;
      i += comment.length;
      continue;
    }
    const startCol = col;
    // Color literal #RRGGBB / #RRGGBBAA
    if (ch === '#') {
      const m = /^#([0-9a-fA-F]{8}|[0-9a-fA-F]{6})(?![0-9a-zA-Z_])/.exec(text.slice(i, i + 10));
      if (!m) {
        diagnostics.push(diag('error', 'LEX_ERROR', 'invalid color literal (expected #RRGGBB or #RRGGBBAA)', { line, column: col }));
        return { tokens, version, versionLine, diagnostics };
      }
      push({ kind: 'color', text: m[0], value: m[0].toLowerCase(), line, column: startCol });
      i += m[0].length;
      col += m[0].length;
      continue;
    }
    // Number: 20, 2.5, .5, 1e3
    const num = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(text.slice(i, i + 64));
    if (num && /[\d.]/.test(ch)) {
      const t = num[0];
      push({ kind: 'number', text: t, value: Number(t), isInt: /^\d+$/.test(t), line, column: startCol });
      i += t.length;
      col += t.length;
      continue;
    }
    // Identifier / keyword
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i, i + 128));
    if (id) {
      push({ kind: 'ident', text: id[0], line, column: startCol });
      i += id[0].length;
      col += id[0].length;
      continue;
    }
    // String literal with \" \' \\ \n \t escapes only.
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let value = '';
      let closed = false;
      while (j < text.length && text[j] !== '\n') {
        if (text[j] === '\\') {
          const e = text[j + 1];
          const map: Record<string, string> = { '"': '"', "'": "'", '\\': '\\', n: '\n', t: '\t' };
          if (e === undefined || !Object.hasOwn(map, e)) {
            diagnostics.push(diag('error', 'LEX_ERROR', 'unsupported escape sequence in string', { line, column: col + (j - i) }));
            return { tokens, version, versionLine, diagnostics };
          }
          value += map[e];
          j += 2;
          continue;
        }
        if (text[j] === ch) {
          closed = true;
          break;
        }
        value += text[j];
        j++;
      }
      if (!closed) {
        diagnostics.push(diag('error', 'LEX_ERROR', 'unterminated string literal', { line, column: startCol }));
        return { tokens, version, versionLine, diagnostics };
      }
      push({ kind: 'string', text: text.slice(i, j + 1), value, line, column: startCol });
      col += j + 1 - i;
      i = j + 1;
      continue;
    }
    const op = OPS.find((o) => text.startsWith(o, i));
    if (op) {
      push({ kind: 'op', text: op, line, column: startCol });
      i += op.length;
      col += op.length;
      continue;
    }
    if (PUNCT.includes(ch)) {
      if (ch === '(' || ch === '[') depth++;
      if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
      push({ kind: 'punct', text: ch, line, column: startCol });
      i++;
      col++;
      continue;
    }
    diagnostics.push(diag('error', 'LEX_ERROR', `unexpected character "${ch}"`, { line, column: col }));
    return { tokens, version, versionLine, diagnostics };
  }
  if (lastKind() !== 'newline') push({ kind: 'newline', text: '\n', line, column: col });
  push({ kind: 'eof', text: '', line, column: col });
  return { tokens, version, versionLine, diagnostics };
}
