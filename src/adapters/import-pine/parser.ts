/**
 * Recursive-descent parser for the restricted Pine subset → AST (data only).
 *
 * Accepted statement forms (one per line):
 *   indicator(...)              plot(...)              name = expr          [int|float] name = expr
 * Accepted expressions: literals (int, float, string, bool, #color), dotted names
 * (close, color.red, ta.ema), calls with positional/named args, unary minus on numbers,
 * parentheses. Every other construct produces a precise diagnostic and an `unsupported` node,
 * so the mapper can never misread an unknown operation as a known one.
 */
import type { Diagnostic } from '../../domain/shared';
import { diag } from '../../domain/shared';
import type { Token } from './lexer';
import { PINE_LIMITS, lex } from './lexer';

interface Pos {
  readonly line: number;
  readonly column: number;
}

export type Expr =
  | ({ readonly type: 'number'; readonly value: number; readonly isInt: boolean } & Pos)
  | ({ readonly type: 'string'; readonly value: string } & Pos)
  | ({ readonly type: 'bool'; readonly value: boolean } & Pos)
  | ({ readonly type: 'color'; readonly value: string } & Pos)
  | ({ readonly type: 'name'; readonly name: string } & Pos)
  | ({ readonly type: 'call'; readonly callee: string; readonly args: readonly Arg[] } & Pos)
  | ({ readonly type: 'unsupported'; readonly reason: string; readonly callee?: string } & Pos);

export interface Arg extends Pos {
  readonly name: string | null;
  readonly value: Expr;
}

export type Stmt =
  | ({ readonly type: 'expr'; readonly expr: Expr } & Pos)
  | ({ readonly type: 'assign'; readonly name: string; readonly op: '=' | ':='; readonly declaredType: string | null; readonly value: Expr } & Pos);

export interface Program {
  readonly version: number | null;
  readonly versionLine: number | null;
  readonly statements: readonly Stmt[];
}

export interface ParseResult {
  readonly program: Program;
  readonly diagnostics: readonly Diagnostic[];
}

const KEYWORD_CODES: Record<string, [string, string]> = {
  if: ['CONTROL_FLOW_NOT_SUPPORTED', 'if/else blocks are not supported'],
  else: ['CONTROL_FLOW_NOT_SUPPORTED', 'if/else blocks are not supported'],
  for: ['CONTROL_FLOW_NOT_SUPPORTED', 'loops are not supported'],
  while: ['CONTROL_FLOW_NOT_SUPPORTED', 'loops are not supported'],
  switch: ['CONTROL_FLOW_NOT_SUPPORTED', 'switch is not supported'],
  var: ['PERSISTENT_STATE_NOT_SUPPORTED', '`var` keeps state across bars; not supported'],
  varip: ['PERSISTENT_STATE_NOT_SUPPORTED', '`varip` escapes realtime rollback; not supported'],
  import: ['LIBRARY_IMPORT_NOT_SUPPORTED', 'importing libraries is not supported (no external code is loaded)'],
  export: ['USER_TYPES_NOT_SUPPORTED', 'exports/libraries are not supported'],
  method: ['USER_FUNCTION_NOT_SUPPORTED', 'user-defined methods are not supported'],
  type: ['USER_TYPES_NOT_SUPPORTED', 'user-defined types are not supported'],
  enum: ['USER_TYPES_NOT_SUPPORTED', 'enums are not supported'],
  return: ['CONTROL_FLOW_NOT_SUPPORTED', 'return is not supported'],
  break: ['CONTROL_FLOW_NOT_SUPPORTED', 'break is not supported'],
  continue: ['CONTROL_FLOW_NOT_SUPPORTED', 'continue is not supported'],
};
const TYPE_PREFIXES = new Set(['int', 'float', 'bool', 'string', 'color']);

class Parser {
  private readonly t: Token[];
  private i = 0;
  readonly diags: Diagnostic[] = [];

  constructor(tokens: Token[]) {
    this.t = tokens;
  }

  private peek(o = 0): Token {
    return this.t[Math.min(this.i + o, this.t.length - 1)];
  }

  private next(): Token {
    const tok = this.peek();
    if (this.i < this.t.length - 1) this.i++;
    return tok;
  }

  private is(kind: Token['kind'], text?: string, o = 0): boolean {
    const tok = this.peek(o);
    return tok.kind === kind && (text === undefined || tok.text === text);
  }

  private error(code: string, message: string, tok: Pos): void {
    this.diags.push(diag('error', code, message, { line: tok.line, column: tok.column }));
  }

  private skipLine(): void {
    while (!this.is('newline') && !this.is('eof')) this.next();
  }

  program(version: number | null, versionLine: number | null): Program {
    const statements: Stmt[] = [];
    while (!this.is('eof')) {
      if (this.is('newline')) {
        this.next();
        continue;
      }
      const s = this.statement();
      if (s) statements.push(s);
      if (!this.is('newline') && !this.is('eof')) {
        this.trailing();
        this.skipLine();
      }
    }
    return { version, versionLine, statements };
  }

  /** Explains why something follows a complete statement. */
  private trailing(): void {
    const tok = this.peek();
    if (tok.kind === 'op' && (tok.text === '?' || tok.text === ':')) this.error('TERNARY_NOT_SUPPORTED', 'conditional expressions (?:) are not supported', tok);
    else if (tok.kind === 'op' && tok.text === '=>') this.error('USER_FUNCTION_NOT_SUPPORTED', 'user-defined functions are not supported', tok);
    else if (tok.kind === 'op') this.error('OPERATOR_NOT_SUPPORTED', `operator "${tok.text}" is not supported: only a single built-in call per value is recognized`, tok);
    else if (tok.kind === 'punct' && tok.text === '[') this.error('HISTORY_REFERENCE_NOT_SUPPORTED', 'history references like x[1] are not supported', tok);
    else this.error('SYNTAX_ERROR', `unexpected "${tok.text}"`, tok);
  }

  private statement(): Stmt | null {
    const tok = this.peek();
    if (tok.kind === 'indent') {
      this.error('BLOCK_NOT_SUPPORTED', 'indented blocks (functions, if/for bodies, line continuation outside brackets) are not supported', tok);
      this.skipLine();
      return null;
    }
    if (tok.kind === 'ident' && Object.hasOwn(KEYWORD_CODES, tok.text)) {
      const [code, msg] = KEYWORD_CODES[tok.text];
      this.error(code, msg, tok);
      this.skipLine();
      return null;
    }
    if (tok.kind === 'punct' && tok.text === '[') {
      this.error('TUPLE_NOT_SUPPORTED', 'tuple destructuring ([a, b] = ...) is not supported', tok);
      this.skipLine();
      return null;
    }
    let declaredType: string | null = null;
    if (tok.kind === 'ident' && TYPE_PREFIXES.has(tok.text) && this.is('ident', undefined, 1)) {
      declaredType = tok.text;
      this.next();
    }
    const head = this.peek();
    if (head.kind === 'ident' && this.peek(1).kind === 'op' && ['=', ':=', '+=', '-=', '*=', '/=', '%='].includes(this.peek(1).text)) {
      const name = this.next().text;
      const opTok = this.next();
      if (opTok.text !== '=' && opTok.text !== ':=') {
        this.error('OPERATOR_NOT_SUPPORTED', `compound assignment "${opTok.text}" is not supported`, opTok);
        this.skipLine();
        return null;
      }
      const value = this.expr(0);
      return { type: 'assign', name, op: opTok.text as '=' | ':=', declaredType, value, line: head.line, column: head.column };
    }
    if (declaredType !== null) {
      this.error('SYNTAX_ERROR', 'expected an assignment after the type', head);
      this.skipLine();
      return null;
    }
    const expr = this.expr(0);
    return { type: 'expr', expr, line: tok.line, column: tok.column };
  }

  private expr(depth: number): Expr {
    const tok = this.peek();
    if (depth > PINE_LIMITS.maxDepth) {
      this.error('TOO_DEEP', `nesting deeper than ${PINE_LIMITS.maxDepth}`, tok);
      this.skipLine();
      return { type: 'unsupported', reason: 'too deep', line: tok.line, column: tok.column };
    }
    let e = this.primary(depth);
    if (this.is('punct', '(')) e = this.call(e, depth);
    if (this.is('punct', '[')) {
      this.error('HISTORY_REFERENCE_NOT_SUPPORTED', 'history references like x[1] are not supported', this.peek());
      return { type: 'unsupported', reason: 'history reference', line: tok.line, column: tok.column };
    }
    return e;
  }

  private primary(depth: number): Expr {
    const tok = this.next();
    const pos = { line: tok.line, column: tok.column };
    switch (tok.kind) {
      case 'number':
        return { type: 'number', value: tok.value as number, isInt: !!tok.isInt, ...pos };
      case 'string':
        return { type: 'string', value: tok.value as string, ...pos };
      case 'color':
        return { type: 'color', value: tok.value as string, ...pos };
      case 'ident': {
        if (tok.text === 'true' || tok.text === 'false') return { type: 'bool', value: tok.text === 'true', ...pos };
        if (tok.text === 'na') {
          this.error('NA_NOT_SUPPORTED', '`na` values are not supported in the import subset', tok);
          return { type: 'unsupported', reason: 'na', ...pos };
        }
        if (tok.text === 'not') {
          this.error('OPERATOR_NOT_SUPPORTED', 'logical operators are not supported', tok);
          return { type: 'unsupported', reason: 'operator', ...pos };
        }
        let name = tok.text;
        while (this.is('punct', '.') && this.is('ident', undefined, 1)) {
          this.next();
          name += '.' + this.next().text;
        }
        return { type: 'name', name, ...pos };
      }
      case 'op':
        if (tok.text === '-' && this.is('number')) {
          const n = this.next();
          return { type: 'number', value: -(n.value as number), isInt: !!n.isInt, ...pos };
        }
        this.error('OPERATOR_NOT_SUPPORTED', `operator "${tok.text}" is not supported`, tok);
        return { type: 'unsupported', reason: 'operator', ...pos };
      case 'punct':
        if (tok.text === '(') {
          const inner = this.expr(depth + 1);
          if (!this.is('punct', ')')) {
            if (this.peek().kind === 'op') this.trailing();
            else this.error('SYNTAX_ERROR', 'expected ")"', this.peek());
            return { type: 'unsupported', reason: 'syntax', ...pos };
          }
          this.next();
          return inner;
        }
        if (tok.text === '[') {
          this.error('TUPLE_NOT_SUPPORTED', 'tuples/arrays are not supported', tok);
          return { type: 'unsupported', reason: 'tuple', ...pos };
        }
        this.error('SYNTAX_ERROR', `unexpected "${tok.text}"`, tok);
        return { type: 'unsupported', reason: 'syntax', ...pos };
      default:
        this.error('SYNTAX_ERROR', tok.kind === 'eof' || tok.kind === 'newline' ? 'unexpected end of statement' : `unexpected "${tok.text}"`, tok);
        return { type: 'unsupported', reason: 'syntax', ...pos };
    }
  }

  private call(callee: Expr, depth: number): Expr {
    const open = this.next();
    if (callee.type !== 'name') {
      this.error('SYNTAX_ERROR', 'only named functions can be called', open);
      return { type: 'unsupported', reason: 'call', line: open.line, column: open.column };
    }
    const args: Arg[] = [];
    let ok = true;
    if (!this.is('punct', ')')) {
      for (;;) {
        const at = this.peek();
        let name: string | null = null;
        if (at.kind === 'ident' && this.is('op', '=', 1)) {
          name = at.text;
          this.next();
          this.next();
        }
        const value = this.expr(depth + 1);
        if (value.type === 'unsupported') ok = false;
        args.push({ name, value, line: at.line, column: at.column });
        if (this.is('punct', ',')) {
          this.next();
          continue;
        }
        if (this.is('punct', ')')) break;
        if (ok) this.trailing();
        // Recover to the closing bracket of this call on the same logical line.
        while (!this.is('punct', ')') && !this.is('newline') && !this.is('eof')) this.next();
        ok = false;
        break;
      }
    }
    if (this.is('punct', ')')) this.next();
    else if (ok) this.error('SYNTAX_ERROR', 'expected ")"', this.peek());
    if (this.is('op', '=>')) {
      this.error('USER_FUNCTION_NOT_SUPPORTED', 'user-defined functions are not supported', this.peek());
      this.skipLine();
      return { type: 'unsupported', reason: 'function', line: callee.line, column: callee.column };
    }
    if (!ok) return { type: 'unsupported', reason: 'arguments', callee: callee.name, line: callee.line, column: callee.column };
    return { type: 'call', callee: callee.name, args, line: callee.line, column: callee.column };
  }
}

export function parsePine(source: string): ParseResult {
  const lexed = lex(source);
  if (lexed.diagnostics.some((d) => d.severity === 'error')) {
    return { program: { version: lexed.version, versionLine: lexed.versionLine, statements: [] }, diagnostics: lexed.diagnostics };
  }
  const p = new Parser(lexed.tokens);
  const program = p.program(lexed.version, lexed.versionLine);
  return { program, diagnostics: [...lexed.diagnostics, ...p.diags] };
}
