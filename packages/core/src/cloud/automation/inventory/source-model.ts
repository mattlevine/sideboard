/**
 * One source file as the inventory reads it: its functions, calls and names,
 * and the text an expression stands for when that is fixed. Nothing is run.
 * Whatever cannot be told is null, so the caller says so instead of guessing.
 */
import { posix } from 'node:path';
import type { SourceLanguage } from './source-lex.js';
import { isName, OPEN, punct, SourceShape, type Call, type SourceFunction, type Span } from './source-shape.js';

export type { Argument, Call, SourceFunction, Span } from './source-shape.js';

export interface Where {
  /** The Mac home folder. */
  home: string;
  /** Where the job runs: relative paths start here. */
  cwd: string;
}

const DECLARE = new Set(['const', 'let', 'var', 'export']);
/** How far one value is followed into others, and how long it may grow. */
const DEPTH_MAX = 60;
const TEXT_MAX = 100_000;

export class SourceFile extends SourceShape {
  readonly functions: SourceFunction[];
  readonly calls: Call[];
  /** `scope:name` → where each value given to it is written; null when one is not a plain assignment. */
  private readonly values = new Map<string, Span[] | null>();
  private readonly resolving = new Set<string>();
  private readonly resolved = new Map<string, string | null>();
  private depth = 0;

  constructor(
    readonly path: string,
    text: string,
    lang: SourceLanguage,
    readonly where: Where,
  ) {
    super(text, lang);
    this.functions = this.findFunctions();
    this.scopes = new Int32Array(this.tokens.length).fill(-1);
    // Outer ones first, so the innermost is written last.
    for (const [n, fn] of [...this.functions.entries()].sort((a, b) => a[1].from - b[1].from)) this.scopes.fill(n, fn.from, fn.to);
    this.findValues();
    this.calls = this.findCalls();
  }

  private findValues(): void {
    const t = this.tokens;
    const note = (scope: number, name: string, span: Span | null) => {
      const key = `${scope}:${name}`;
      const seen = this.values.get(key);
      if (seen === null) return;
      this.values.set(key, span ? [...(seen ?? []), span] : null);
    };
    /** Changed from inside a function: the value at the top of the file no longer holds. */
    const spoil: string[] = [];
    for (let i = 0; i < t.length; i += 1) {
      if (!isName(t[i])) continue;
      const name = t[i]!.text;
      const [prev, next] = [t[i - 1], t[i + 1]];
      const scope = this.scopeOf(i);
      const declared = prev?.kind === 'name' && DECLARE.has(prev.text);
      const starts = !prev || prev.kind === 'nl' || punct(prev, ';') || punct(prev, '{') || declared;
      if (isName(prev, 'global') || isName(prev, 'nonlocal')) spoil.push(name);
      else if (isName(prev, 'for') || isName(prev, 'as') || (isName(prev) && isName(next, 'of'))) note(scope, name, null);
      else if (next?.kind === 'punct' && ['+=', '-=', '*=', '/=', '||', '??'].includes(next.text) && (next.text.endsWith('=') || punct(t[i + 2], '='))) {
        note(scope, name, null);
        spoil.push(name);
      } else if (punct(next, '=') && t[i]!.depth === 0 && !punct(prev, '.')) {
        // After anything else (`if x: name = …`, `a, name = …`) it may or may not be given.
        note(scope, name, starts ? { from: i + 2, to: this.endOf(i + 2) } : null);
        if (this.lang === 'js' && !declared && scope >= 0) spoil.push(name);
      } else if (starts && punct(next, ',') && this.lang === 'py') note(scope, name, null);
    }
    for (const name of spoil) if (this.values.has(`-1:${name}`)) this.values.set(`-1:${name}`, null);
  }

  /** The written values of `name` seen from token `at`, or `'param'`, or null when it cannot be told. */
  valuesOf(name: string, at: number): Span[] | 'param' | null {
    const fn = this.functionAt(at);
    const own = fn ? this.values.get(`${this.functions.indexOf(fn)}:${name}`) : undefined;
    if (own !== undefined) return own;
    if (fn?.params.includes(name)) return 'param';
    return this.values.get(`-1:${name}`) ?? null;
  }

  /** The one literal list or dict `name` was given, at its bracket. */
  private containerOf(name: string, at: number): number | null {
    const spans = this.valuesOf(name, at);
    if (!Array.isArray(spans) || spans.length !== 1) return null;
    const first = this.tokens[spans[0]!.from];
    return first?.kind === 'punct' && OPEN.has(first.text) ? spans[0]!.from : null;
  }

  /** The first item of a list written here or named: a program's name in an argument list. */
  firstItem(span: Span): Span | null {
    const t = this.tokens[span.from];
    const open = punct(t, '[') ? span.from : isName(t) && span.to === span.from + 1 ? this.containerOf(t!.text, span.from) : null;
    return open === null ? null : (this.items(open)[0] ?? null);
  }

  private lookup(name: string, at: number): string | null {
    if (name === '__file__' || name === '__filename') return this.path;
    if (name === '__dirname') return posix.dirname(this.path);
    const spans = this.valuesOf(name, at);
    if (!Array.isArray(spans)) return null;
    const key = `${this.scopeOf(at)}:${name}`;
    const had = this.resolved.get(key);
    if (had !== undefined) return had;
    if (this.resolving.has(key)) return null;
    this.resolving.add(key);
    const found = new Set(spans.map((s) => this.text(s)));
    this.resolving.delete(key);
    const value = found.size === 1 ? ([...found][0] ?? null) : null;
    this.resolved.set(key, value);
    return value;
  }

  /** The text a span stands for, or null. */
  text(span: Span): string | null {
    const read = this.expression(span.from, span.to);
    return read && read.next === span.to ? read.value : null;
  }

  /** The expression starting at `from`: its text and where it ends. Null when it is not one that can be told. */
  expression(from: number, limit: number = this.tokens.length): { value: string; next: number } | null {
    if (this.depth >= DEPTH_MAX) return null;
    this.depth += 1;
    try {
      const read = this.joined(from, limit);
      return read && read.value.length <= TEXT_MAX ? read : null;
    } finally {
      this.depth -= 1;
    }
  }

  private joined(from: number, limit: number): { value: string; next: number } | null {
    let left = this.operand(from, limit);
    while (left && left.next < limit && left.value.length <= TEXT_MAX) {
      const op = this.tokens[left.next]!;
      const path = this.lang === 'py' && punct(op, '/');
      if (!punct(op, '+') && !path) break;
      const right = this.operand(left.next + 1, limit);
      if (!right) return null;
      left = { value: path ? posix.resolve(posix.resolve(this.where.cwd, left.value), right.value) : left.value + right.value, next: right.next };
    }
    return left;
  }

  private operand(from: number, limit: number): { value: string; next: number } | null {
    const t = this.tokens;
    const first = t[from];
    if (!first || from >= limit) return null;
    let value: string | null = null;
    let next = from;
    if (first.kind === 'str') {
      let text = '';
      // Python joins strings written side by side.
      for (; next < limit && t[next]!.kind === 'str'; next += 1) {
        const pieces = t[next]!.pieces!.map((p) => ('text' in p ? p.text : p.name === null ? null : this.lookup(p.name, from)));
        if (pieces.some((p) => p === null)) return null;
        text += pieces.join('');
        if (this.lang === 'js') {
          next += 1;
          break;
        }
      }
      value = text;
    } else if (punct(first, '(')) {
      const close = this.pairOf(from);
      value = this.text(this.trim({ from: from + 1, to: close }));
      next = close + 1;
    } else if (first.kind === 'name') {
      const named = this.named(from);
      if (!named) return null;
      value = named.value;
      next = named.next;
    }
    if (value === null) return null;
    return this.suffixes(value, next, limit);
  }

  /** A name, a dotted name or a call of one that stands for text. */
  private named(from: number): { value: string; next: number } | null {
    const t = this.tokens;
    let at = from;
    if (isName(t[at], 'new')) at += 1;
    let name = t[at]?.text ?? '';
    let next = at + 1;
    while (punct(t[next], '.') && isName(t[next + 1])) {
      const longer = `${name}.${t[next + 1]!.text}`;
      // A method on a value is read by `suffixes`; a module's function or member belongs to the name.
      if (!/^(os|os\.path|os\.environ|path|pathlib|Path|process|process\.env|import|import\.meta|textwrap)$/.test(name)) break;
      name = longer;
      next += 2;
    }
    const arg = (span: Span | undefined) => (span ? this.text(span) : null);
    if (name === 'os.environ' || name === 'process.env') {
      if (punct(t[next], '[') && t[next + 1]?.text === 'HOME' && punct(t[next + 2], ']')) return { value: this.where.home, next: next + 3 };
      return null;
    }
    if (name === 'process.env.HOME') return { value: this.where.home, next };
    if (name === 'import.meta.url') return { value: this.path, next };
    if (name === 'import.meta.dirname') return { value: posix.dirname(this.path), next };
    if (name === 'os.sep' || name === 'path.sep') return { value: '/', next };
    if (punct(t[next], '(')) {
      const args = this.items(next);
      const after = this.pairOf(next) + 1;
      const parts = () => {
        const texts = args.map((a) => this.text(a));
        return texts.every((p): p is string => p !== null) ? texts : null;
      };
      const done = (value: string | null) => (value === null ? null : { value, next: after });
      const cwd = this.where.cwd;
      switch (name) {
        case 'os.path.join':
        case 'Path':
        case 'pathlib.Path':
        case 'path.join':
        case 'join': {
          const p = parts();
          // Python starts again at an absolute part; JavaScript joins it on.
          if (!p) return null;
          if (!p.length) return done('.');
          return done(this.lang === 'py' ? p.reduce((a, b) => (b.startsWith('/') ? b : posix.join(a, b))) : posix.join(...p));
        }
        case 'path.resolve':
        case 'resolve':
        case 'os.path.abspath':
        case 'os.path.realpath':
        case 'os.path.normpath': {
          const p = parts();
          return done(p && posix.resolve(cwd, ...p));
        }
        case 'os.path.dirname':
        case 'path.dirname':
        case 'dirname': {
          const p = arg(args[0]);
          return done(p === null ? null : posix.dirname(p));
        }
        case 'os.path.expanduser': {
          const p = arg(args[0]);
          return done(p === null ? null : this.expandHome(p));
        }
        case 'Path.home':
        case 'os.homedir':
        case 'homedir':
          return done(this.where.home);
        case 'str':
        case 'fileURLToPath':
          return done(arg(args[0]));
        case 'URL': {
          const p = arg(args[0]);
          const base = args[1] ? arg(args[1]) : null;
          return done(p !== null && base === this.path ? posix.resolve(posix.dirname(this.path), p) : null);
        }
        case 'os.getenv':
        case 'os.environ.get':
          return done(arg(args[0]) === 'HOME' ? this.where.home : null);
        default:
          return null;
      }
    }
    if (punct(t[next], '[') && t[next + 1]?.kind === 'str' && punct(t[next + 2], ']')) {
      const value = this.member(name, t[next + 1]!.text, from);
      return value === null ? null : { value, next: next + 3 };
    }
    if (punct(t[next], '.') && isName(t[next + 1]) && !punct(t[next + 2], '(')) {
      const value = this.member(name, t[next + 1]!.text, from);
      if (value !== null) return { value, next: next + 2 };
    }
    const value = this.lookup(name, from);
    return value === null ? null : { value, next };
  }

  /** `NAME['key']` of a dict written in this file. */
  private member(name: string, key: string, at: number): string | null {
    const open = this.containerOf(name, at);
    if (open === null || !punct(this.tokens[open], '{')) return null;
    for (const item of this.items(open)) {
      const k = this.tokens[item.from]!;
      if ((k.kind === 'str' || k.kind === 'name') && k.text === key && punct(this.tokens[item.from + 1], ':')) {
        return this.text({ from: item.from + 2, to: item.to });
      }
    }
    return null;
  }

  private suffixes(start: string, from: number, limit: number): { value: string; next: number } | null {
    const t = this.tokens;
    let value = start;
    let next = from;
    while (next < limit && punct(t[next], '.') && isName(t[next + 1])) {
      const method = t[next + 1]!.text;
      const called = punct(t[next + 2], '(');
      const args = called ? this.items(next + 2) : [];
      const after = called ? this.pairOf(next + 2) + 1 : next + 2;
      if (method === 'parent' && !called) value = posix.dirname(value);
      else if ((method === 'resolve' || method === 'absolute') && !args.length) value = posix.resolve(this.where.cwd, value);
      else if (method === 'expanduser' && !args.length) value = this.expandHome(value);
      else if (method === 'strip' && called && !args.length) value = value.trim();
      else if (method === 'rstrip' && called && !args.length) value = value.trimEnd();
      else if (method === 'lstrip' && called && !args.length) value = value.trimStart();
      else if (method === 'joinpath' || method === 'with_name') {
        const parts = args.map((a) => this.text(a));
        if (!parts.every((p): p is string => p !== null)) return null;
        value = posix.join(method === 'with_name' ? posix.dirname(value) : value, ...parts);
      } else if (method === 'parents' && punct(t[next + 2], '[')) {
        const depth = Number(t[next + 3]?.text);
        if (!Number.isInteger(depth) || depth < 0 || depth > 20) return null;
        for (let i = 0; i <= depth; i += 1) value = posix.dirname(value);
        next += 5;
        continue;
      } else if (method !== 'as_posix' || args.length) return null;
      next = after;
    }
    return { value, next };
  }

  expandHome(path: string): string {
    return path === '~' || path.startsWith('~/') ? posix.join(this.where.home, path.slice(1)) : path;
  }
}
