/**
 * Architecture checker (ADR-0008, docs/architecture/04-dependency-rules.md §3–4).
 *
 * Uses only the TypeScript Compiler API that is already a dev dependency:
 *  - ts.createProgram over every .ts file of the checked root (src/, server/, playground/);
 *  - every import form is collected (import, import type, export … from, export * from,
 *    import("x") types, dynamic import(), require(), import x = require());
 *  - every specifier is resolved with ts.resolveModuleName and the real compilerOptions
 *    (including `paths` aliases). An unresolvable specifier is a violation (R-13).
 * Rules come from docs/architecture/boundaries.json; nothing is hard-coded here except the
 * mapping of a from-layer to the rule id reported for a matrix violation.
 */
import ts from 'typescript';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';

export interface ModuleDef {
  paths: string[];
  publicEntry?: string;
  layer: string;
  env?: 'browser' | 'node';
}

export interface Boundaries {
  modules: Record<string, ModuleDef>;
  allow: Record<string, string[]>;
  publicEntryRequired: string[];
  playgroundAllowedFiles: string[];
  browserEntries: string[];
  browserForbiddenReachable: string[];
  externalPackages: Record<string, string[]>;
  forbiddenGlobals: { layers: string[]; modulesAlso: string[]; identifiers: string[]; callPatterns: string[] };
  normalizationFormulaOwner: string;
  normalizationFormulaAllowlist: { file: string; text: string; reason: string }[];
  unresolvedImport: 'fail';
  cycles: 'fail';
  /** Temporary extra paths for the present layout (G2 deferred). Never changes `allow`. */
  currentLayout?: { modules: Record<string, { paths: string[]; publicEntry?: string }> };
  /** Known violations kept on purpose; each must name an ADR. Unused entries are reported. */
  exceptions?: { ruleId: string; file: string; target?: string; reason: string; adr: string }[];
}

export interface Violation {
  ruleId: string;
  file: string;
  line?: number;
  target?: string;
  message: string;
}

export interface Edge {
  from: string;
  to: string;
  kind: 'internal' | 'external' | 'node' | 'asset';
  spec: string;
  form: string;
  line: number;
}

export interface CheckResult {
  files: string[];
  edges: Edge[];
  violations: Violation[];
  /** Violations matched by `exceptions` in boundaries.json (reported, not failing). */
  excepted: Violation[];
  unusedExceptions: NonNullable<Boundaries['exceptions']>;
  moduleOf: (file: string) => string | null;
}

export function loadBoundaries(path: string): Boundaries {
  if (!existsSync(path)) throw new Error(`boundaries.json not found: ${path}`);
  const b = JSON.parse(readFileSync(path, 'utf8')) as Boundaries;
  for (const k of ['modules', 'allow', 'forbiddenGlobals', 'browserEntries'] as const) {
    if (!b[k]) throw new Error(`boundaries.json: missing "${k}"`);
  }
  for (const m of Object.keys(b.modules)) if (!(m in b.allow)) throw new Error(`boundaries.json: module ${m} has no allow row`);
  return b;
}

// ------------------------------------------------------------------ helpers
const toPosix = (p: string) => p.split(sep).join('/');

function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
      if (glob[i + 1] === '/') i++;
    } else if (c === '*') re += '[^/]*';
    else re += c.replace(/[.+^${}()|[\]\\?]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => {
    if (f === 'node_modules' || f === 'dist' || f.startsWith('.')) return [];
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : /\.(m?ts|tsx)$/.test(f) && !f.endsWith('.d.ts') ? [p] : [];
  });
}

const NODE_BUILTINS = new Set(builtinModules);
const isNodeSpecifier = (s: string) => s.startsWith('node:') || NODE_BUILTINS.has(s.split('/')[0]);
const packageName = (s: string) => (s.startsWith('@') ? s.split('/').slice(0, 2).join('/') : s.split('/')[0]);

/** Node-style lookup of a package file: node_modules/<spec> in the importer's folder or any parent. */
function packageFileExists(fromDir: string, spec: string): boolean {
  for (let d = fromDir; ; d = dirname(d)) {
    if (existsSync(join(d, 'node_modules', spec))) return true;
    if (dirname(d) === d) return false;
  }
}

function compilerOptions(root: string): ts.CompilerOptions {
  const cfg = join(root, 'tsconfig.json');
  const defaults: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    types: [],
  };
  if (!existsSync(cfg)) return defaults;
  const read = ts.readConfigFile(cfg, ts.sys.readFile);
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root);
  return { ...parsed.options, noEmit: true };
}

// rule reported for a forbidden edge, by the importing module's layer
const MATRIX_RULE: Record<string, string> = {
  domain: 'R-01',
  application: 'R-06',
  adapter: 'R-07',
  host: 'R-08',
  server: 'R-10',
  presentation: 'R-MX',
  contract: 'R-MX',
  composition: 'R-MX',
};

// ------------------------------------------------------------------ checker
export function check(root: string, boundaries: Boundaries): CheckResult {
  root = resolve(root);
  const rel = (abs: string) => toPosix(relative(root, abs));
  const files = ['src', 'server', 'playground'].flatMap((d) => walk(join(root, d))).sort();
  const options = compilerOptions(root);
  const host = ts.createCompilerHost(options, true);
  const program = ts.createProgram({ rootNames: files, options, host });
  const checker = program.getTypeChecker();

  // module table: target paths + temporary present-layout paths
  const table = Object.entries(boundaries.modules).map(([name, def]) => {
    const extra = boundaries.currentLayout?.modules[name];
    const globs = [...def.paths, ...(extra?.paths ?? [])].map(globToRegExp);
    const entries = [def.publicEntry, extra?.publicEntry].filter((x): x is string => !!x);
    return { name, def, globs, entries };
  });
  const moduleCache = new Map<string, string | null>();
  const moduleOf = (relPath: string): string | null => {
    if (!moduleCache.has(relPath)) {
      // exact file entries win over directory globs (present-layout mapping is per file)
      const exact = table.find((m) => [...m.def.paths, ...(boundaries.currentLayout?.modules[m.name]?.paths ?? [])].includes(relPath));
      moduleCache.set(relPath, exact?.name ?? table.find((m) => m.globs.some((g) => g.test(relPath)))?.name ?? null);
    }
    return moduleCache.get(relPath)!;
  };
  const def = (m: string) => boundaries.modules[m];
  const layerMatches = (m: string, pattern: string) => (pattern.endsWith('/*') ? m.startsWith(pattern.slice(0, -1)) : m === pattern);

  const violations: Violation[] = [];
  const edges: Edge[] = [];
  const add = (v: Violation) => violations.push(v);

  // ---- collect and resolve every import form
  for (const abs of files) {
    const sf = program.getSourceFile(abs);
    if (!sf) continue;
    const from = rel(abs);
    const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const record = (specNode: ts.Expression | undefined, form: string, at: ts.Node) => {
      if (!specNode || !ts.isStringLiteralLike(specNode)) {
        add({ ruleId: 'R-13', file: from, line: lineOf(at), message: `${form}: non-literal module specifier cannot be analysed` });
        return;
      }
      const spec = specNode.text;
      const line = lineOf(at);
      if (isNodeSpecifier(spec)) return void edges.push({ from, to: spec.startsWith('node:') ? spec : `node:${spec}`, kind: 'node', spec, form, line });
      const r = ts.resolveModuleName(spec, abs, options, ts.sys).resolvedModule;
      if (r) {
        const target = r.resolvedFileName;
        if (r.isExternalLibraryImport || target.includes('/node_modules/')) {
          edges.push({ from, to: packageName(spec), kind: 'external', spec, form, line });
        } else edges.push({ from, to: rel(target.replace(/\.d\.ts$/, '.ts')), kind: 'internal', spec, form, line });
        return;
      }
      // non-code assets (css) next to the importer are allowed; anything else is unresolvable
      if (spec.startsWith('.') && /\.(css|svg|png|json)$/.test(spec) && existsSync(resolve(dirname(abs), spec))) {
        edges.push({ from, to: rel(resolve(dirname(abs), spec)), kind: 'asset', spec, form, line });
        return;
      }
      // a package's stylesheet (e.g. a self-hosted web font) is a dependency on that package:
      // an external edge, so the per-layer package allowlist (R-05) still applies to it
      if (!spec.startsWith('.') && /\.css$/.test(spec) && packageFileExists(dirname(abs), spec)) {
        edges.push({ from, to: packageName(spec), kind: 'external', spec, form, line });
        return;
      }
      add({ ruleId: 'R-13', file: from, line, target: spec, message: `unresolvable import "${spec}" (${form})` });
    };
    const visit = (n: ts.Node): void => {
      if (ts.isImportDeclaration(n)) record(n.moduleSpecifier, n.importClause?.isTypeOnly ? 'import type' : 'import', n);
      else if (ts.isExportDeclaration(n) && n.moduleSpecifier) record(n.moduleSpecifier, n.exportClause ? 'export from' : 'export * from', n);
      else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) record(n.moduleReference.expression, 'import = require()', n);
      else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument)) record(n.argument.literal as ts.Expression, 'import() type', n);
      else if (ts.isCallExpression(n)) {
        if (n.expression.kind === ts.SyntaxKind.ImportKeyword) record(n.arguments[0], 'dynamic import()', n);
        else if (ts.isIdentifier(n.expression) && n.expression.text === 'require' && n.arguments.length === 1) record(n.arguments[0], 'require()', n);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  // ---- every checked file belongs to exactly one module
  for (const abs of files) {
    const f = rel(abs);
    if (!moduleOf(f)) add({ ruleId: 'R-00', file: f, message: 'file is not mapped to any module in boundaries.json' });
  }

  // ---- edge rules: matrix (R-01/03/06/07/08/10), public entries (R-02), packages (R-05)
  for (const e of edges) {
    const fm = moduleOf(e.from);
    if (!fm) continue;
    const fdef = def(fm);
    const where = { file: e.from, line: e.line };
    if (e.kind === 'asset') continue;
    if (e.kind === 'node' || e.kind === 'external') {
      const listKey = Object.keys(boundaries.externalPackages ?? {}).find((k) => layerMatches(fm, k));
      if (listKey && !boundaries.externalPackages[listKey].includes(e.to)) {
        add({ ruleId: 'R-05', ...where, target: e.to, message: `${fm} may not import package ${e.to} (${e.form})` });
      } else if (e.kind === 'node' && fdef.env === 'browser') {
        add({ ruleId: 'R-09', ...where, target: e.to, message: `browser module ${fm} imports ${e.to} (${e.form})` });
      }
      continue;
    }
    const tm = moduleOf(e.to);
    if (!tm) {
      add({ ruleId: 'R-00', ...where, target: e.to, message: `import of unmapped file ${e.to} (${e.form})` });
      continue;
    }
    if (fm === 'playground') {
      if (!boundaries.playgroundAllowedFiles.includes(e.to) && tm !== 'playground') {
        add({ ruleId: 'R-08', ...where, target: e.to, message: `playground may import only ${boundaries.playgroundAllowedFiles.join(', ')} — got ${e.to} (${e.form})` });
      }
      continue;
    }
    if (tm === fm) continue;
    if (!(boundaries.allow[fm] ?? []).includes(tm)) {
      const research = new Set(['domain/research', 'domain/charting']);
      const ruleId = research.has(fm) && research.has(tm) ? 'R-03' : (MATRIX_RULE[fdef.layer] ?? 'R-MX');
      add({ ruleId, ...where, target: e.to, message: `${fm} → ${tm} is not allowed (${e.form} "${e.spec}")` });
      continue;
    }
    if (boundaries.publicEntryRequired.includes(tm) && fdef.layer !== 'composition') {
      const t = table.find((m) => m.name === tm)!;
      if (!t.entries.includes(e.to)) {
        add({ ruleId: 'R-02', ...where, target: e.to, message: `${fm} → ${tm} must go through ${t.entries.join(' or ') || 'its index.ts'} (deep import ${e.to})` });
      }
    }
  }

  // ---- R-04: forbidden globals in pure layers (resolved through the type checker)
  const fg = boundaries.forbiddenGlobals;
  const banned = new Set(fg.identifiers);
  const isPure = (m: string) => fg.layers.includes(def(m).layer) || fg.modulesAlso.includes(m);
  const declaredInProject = (sym: ts.Symbol | undefined) =>
    !!sym?.declarations?.some((d) => {
      const fn = d.getSourceFile().fileName;
      return !fn.includes('/node_modules/') && !/lib\.[\w.]+\.d\.ts$/.test(fn);
    });
  for (const abs of files) {
    const f = rel(abs);
    const m = moduleOf(f);
    if (!m || !isPure(m)) continue;
    const sf = program.getSourceFile(abs)!;
    const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && banned.has(n.text)) {
        const p = n.parent;
        const isName =
          (ts.isPropertyAccessExpression(p) && p.name === n) ||
          (ts.isQualifiedName(p) && p.right === n) ||
          ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isShorthandPropertyAssignment(p) || ts.isBindingElement(p) || ts.isParameter(p) || ts.isVariableDeclaration(p)) &&
            (p as ts.NamedDeclaration).name === n && !ts.isShorthandPropertyAssignment(p));
        if (!isName) {
          const sym = checker.getSymbolAtLocation(n);
          if (!declaredInProject(sym)) add({ ruleId: 'R-04', file: f, line: lineOf(n), target: n.text, message: `global "${n.text}" in ${m}` });
        }
      }
      const callee = (x: ts.Expression) => (ts.isPropertyAccessExpression(x) && ts.isIdentifier(x.expression) ? `${x.expression.text}.${x.name.text}` : '');
      if (ts.isCallExpression(n)) {
        const c = callee(n.expression);
        if (c && fg.callPatterns.includes(`${c}()`)) add({ ruleId: 'R-04', file: f, line: lineOf(n), target: `${c}()`, message: `${c}() in ${m}` });
      }
      if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'Date' && !(n.arguments?.length) && fg.callPatterns.includes('new Date()')) {
        add({ ruleId: 'R-04', file: f, line: lineOf(n), target: 'new Date()', message: `argument-less new Date() in ${m}` });
      }
      const qual = ts.isPropertyAccessExpression(n) ? callee(n) : ts.isQualifiedName(n) && ts.isIdentifier(n.left) ? `${n.left.text}.${n.right.text}` : '';
      if (qual && fg.callPatterns.includes(qual)) add({ ruleId: 'R-04', file: f, line: lineOf(n), target: qual, message: `${qual} in ${m}` });
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  // ---- R-09: browser entries must not reach server/** or node:* (transitively, all import forms)
  const forbiddenReach = boundaries.browserForbiddenReachable.map((p) => (p === 'node:*' ? null : globToRegExp(p)));
  const entries = [...new Set([...boundaries.browserEntries, ...files.map(rel).filter((f) => moduleOf(f) === 'playground')])].filter((e) => existsSync(join(root, e)));
  const out = new Map<string, Edge[]>();
  for (const e of edges) out.set(e.from, [...(out.get(e.from) ?? []), e]);
  for (const entry of entries) {
    const prev = new Map<string, string>([[entry, '']]);
    const queue = [entry];
    while (queue.length) {
      const cur = queue.shift()!;
      for (const e of out.get(cur) ?? []) {
        const bad = (e.kind === 'node' && boundaries.browserForbiddenReachable.includes('node:*')) || forbiddenReach.some((g) => g && e.kind === 'internal' && g.test(e.to));
        if (bad) {
          const chain = [e.to, cur];
          for (let p = prev.get(cur); p; p = prev.get(p)) chain.push(p);
          add({ ruleId: 'R-09', file: e.from, line: e.line, target: e.to, message: `browser entry ${entry} reaches ${e.to}: ${chain.reverse().join(' → ')}` });
        }
        if (e.kind === 'internal' && !prev.has(e.to)) {
          prev.set(e.to, cur);
          queue.push(e.to);
        }
      }
    }
  }

  // ---- R-11: cycles at file and module level (Tarjan SCC)
  const internal = edges.filter((e) => e.kind === 'internal');
  const sccs = (nodes: string[], next: (n: string) => string[]) => {
    let index = 0;
    const idx = new Map<string, number>();
    const low = new Map<string, number>();
    const stack: string[] = [];
    const on = new Set<string>();
    const result: string[][] = [];
    const strong = (v: string) => {
      idx.set(v, index);
      low.set(v, index++);
      stack.push(v);
      on.add(v);
      for (const w of next(v)) {
        if (!idx.has(w)) {
          strong(w);
          low.set(v, Math.min(low.get(v)!, low.get(w)!));
        } else if (on.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!));
      }
      if (low.get(v) === idx.get(v)) {
        const comp: string[] = [];
        let w: string;
        do {
          w = stack.pop()!;
          on.delete(w);
          comp.push(w);
        } while (w !== v);
        if (comp.length > 1 || next(v).includes(v)) result.push(comp.sort());
      }
    };
    for (const n of nodes) if (!idx.has(n)) strong(n);
    return result;
  };
  const fileNext = new Map<string, string[]>();
  for (const e of internal) fileNext.set(e.from, [...new Set([...(fileNext.get(e.from) ?? []), e.to])]);
  for (const c of sccs(files.map(rel), (n) => fileNext.get(n) ?? [])) add({ ruleId: 'R-11', file: c[0], message: `file cycle: ${c.join(' ↔ ')}` });
  const modNext = new Map<string, Set<string>>();
  for (const e of internal) {
    const a = moduleOf(e.from);
    const b = moduleOf(e.to);
    if (a && b && a !== b) modNext.set(a, (modNext.get(a) ?? new Set()).add(b));
  }
  for (const c of sccs(Object.keys(boundaries.modules), (n) => [...(modNext.get(n) ?? [])])) add({ ruleId: 'R-11', file: c[0], message: `module cycle: ${c.join(' ↔ ')}` });

  // ---- R-14: normalisation formulas outside their owner (heuristic, allow-list only)
  const formulaLayers = new Set(['presentation', 'adapter', 'composition']);
  for (const abs of files) {
    const f = rel(abs);
    const m = moduleOf(f);
    if (!m || m === boundaries.normalizationFormulaOwner || !formulaLayers.has(def(m).layer)) continue;
    const sf = program.getSourceFile(abs)!;
    const hasDivision = (n: ts.Node): boolean => (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.SlashToken) || !!ts.forEachChild(n, hasDivision);
    const visit = (n: ts.Node): void => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AsteriskToken) {
        const [a, b] = [n.left, n.right];
        const hundred = (x: ts.Expression) => ts.isNumericLiteral(x) && x.text === '100';
        const other = hundred(a) ? b : hundred(b) ? a : null;
        if (other && hasDivision(other)) {
          const text = n.getText(sf);
          if (!boundaries.normalizationFormulaAllowlist.some((x) => x.file === f && x.text === text)) {
            add({ ruleId: 'R-14', file: f, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, target: text, message: `percent formula outside ${boundaries.normalizationFormulaOwner}: ${text}` });
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  // ---- documented exceptions (each with an ADR) are reported separately, never silently
  const exceptions = boundaries.exceptions ?? [];
  const used = new Set<number>();
  const excepted: Violation[] = [];
  const remaining = violations.filter((v) => {
    const k = exceptions.findIndex((x) => x.ruleId === v.ruleId && x.file === v.file && (x.target === undefined || x.target === v.target));
    if (k < 0) return true;
    used.add(k);
    excepted.push(v);
    return false;
  });
  return {
    files: files.map(rel),
    edges,
    violations: remaining,
    excepted,
    unusedExceptions: exceptions.filter((_, k) => !used.has(k)),
    moduleOf,
  };
}

export function formatViolations(vs: Violation[]): string {
  return vs.map((v) => `${v.ruleId}  ${v.file}${v.line ? `:${v.line}` : ''}  ${v.message}`).join('\n');
}
