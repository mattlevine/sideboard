/**
 * One source file as the inventory reads it: its functions, calls and names,
 * and the text an expression stands for when that is fixed, alone or under one
 * way of reaching it (source-frames.ts). Nothing is run. Whatever cannot be
 * told is null, so the caller says so instead of guessing.
 */
import { posix } from 'node:path';
import { braceFormat, percentFormat } from './source-format.js';
import { PLAIN, type Bound, type Frame } from './source-frames.js';
import { memberOf, type SourceLanguage, type StringPiece } from './source-lex.js';
import { isName, OPEN, punct, SourceShape, type Call, type Loop, type SourceFunction, type Span } from './source-shape.js';

export type { Argument, Call, Loop, SourceFunction, Span } from './source-shape.js';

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
/** Shared by every file, so values that pass between files end too. */
let depth = 0;

/** What an imported name stands for: one name of a module, or (`member` null) the module. */
export interface Link {
  file: SourceFile;
  member: string | null;
}

/** A list, tuple, set or dict written out, and where. */
export interface Container {
  file: SourceFile;
  open: number;
  frame: Frame;
}

type Read = { value: string; next: number } | null;

export class SourceFile extends SourceShape {
  readonly functions: SourceFunction[];
  readonly calls: Call[];
  readonly loops: Loop[];
  /** `scope:name` → where each value given to it is written; null when one is not a plain assignment. */
  private readonly values = new Map<string, Span[] | null>();
  private readonly links = new Map<string, Link>();
  private readonly resolving = new Set<string>();
  private readonly resolved = new Map<string, string | null>();
  private main: Span | undefined;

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
    this.loops = this.findLoops();
    this.findValues();
    this.calls = this.findCalls();
  }

  /** What this file's imports name, among the files read with it. */
  link(links: ReadonlyMap<string, Link>): void {
    this.links.clear();
    for (const [name, link] of links) this.links.set(name, link);
    this.resolved.clear();
  }

  linked(name: string): Link | null {
    return this.links.get(name) ?? null;
  }

  scopeAt(i: number): number {
    return this.scopeOf(i);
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
    for (const loop of this.loops) for (const { name } of loop.names) note(this.scopeOf(loop.body.from), name, null);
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

  private defines(name: string, at: number): boolean {
    const fn = this.functionAt(at);
    return Boolean(fn && (fn.params.includes(name) || this.values.has(`${this.functions.indexOf(fn)}:${name}`))) || this.values.has(`-1:${name}`);
  }

  private binds(frame: Frame, name: string, at: number): boolean {
    return frame.file === this && frame.scope === this.scopeOf(at) && frame.bound.has(name);
  }

  /** The one literal list or dict `name` was given, here or in the file it is imported from. */
  containerOf(name: string, at: number, frame: Frame = PLAIN): Container | null {
    if (depth >= DEPTH_MAX) return null;
    depth += 1;
    try {
      if (this.binds(frame, name, at)) {
        const bound = frame.bound.get(name);
        return bound && 'span' in bound ? bound.file.containerAt(bound.span, bound.frame) : null;
      }
      const link = this.defines(name, at) ? null : this.links.get(name);
      if (link) return link.member === null ? null : link.file.containerOf(link.member, -1);
      const spans = this.valuesOf(name, at);
      if (!Array.isArray(spans) || spans.length !== 1) return null;
      return this.containerAt(spans[0]!, this.scopeOf(spans[0]!.from) === frame.scope ? frame : PLAIN);
    } finally {
      depth -= 1;
    }
  }

  /** The list or dict written at `span`, or named there. */
  containerAt(span: Span, frame: Frame = PLAIN): Container | null {
    const first = this.tokens[span.from];
    if (first?.kind === 'punct' && OPEN.has(first.text) && this.pairOf(span.from) === span.to - 1) return { file: this, open: span.from, frame };
    if (first?.kind !== 'name') return null;
    if (span.to === span.from + 1) return this.containerOf(first.text, span.from, frame);
    const link = span.to === span.from + 3 && punct(this.tokens[span.from + 1], '.') ? this.links.get(first.text) : null;
    return link?.member === null ? link.file.containerOf(this.tokens[span.from + 2]!.text, -1) : null;
  }

  /** The key and value of each item of a dict written out. */
  entries(open: number): Array<{ key: string | null; keySpan: Span; value: Span }> {
    return this.items(open).flatMap((item) => {
      const k = this.tokens[item.from]!;
      if (punct(this.tokens[item.from + 1], ':')) {
        return [{ key: k.kind === 'str' || k.kind === 'name' ? k.text : null, keySpan: { from: item.from, to: item.from + 1 }, value: { from: item.from + 2, to: item.to } }];
      }
      // `{ name }` in JavaScript.
      return this.lang === 'js' && k.kind === 'name' && item.to === item.from + 1 ? [{ key: k.text, keySpan: item, value: item }] : [];
    });
  }

  /** The first item of a list written here or named: a program's name in an argument list. */
  firstItem(span: Span): Span | null {
    const container = this.containerAt(span);
    return container && punct(container.file.tokens[container.open], '[') && container.file === this ? (this.items(container.open)[0] ?? null) : null;
  }

  /** The text a name stands for, seen from token `at`. */
  lookup(name: string, at: number, frame: Frame = PLAIN): string | null {
    if (name === '__file__' || name === '__filename') return this.path;
    if (name === '__dirname') return posix.dirname(this.path);
    if (this.binds(frame, name, at)) return textOf(frame.bound.get(name) ?? null);
    const plain = frame.bound.size === 0;
    const key = `${this.scopeOf(at)}:${name}`;
    const had = plain ? this.resolved.get(key) : undefined;
    if (had !== undefined) return had;
    if (this.resolving.has(key)) return null;
    this.resolving.add(key);
    const link = this.defines(name, at) ? null : this.links.get(name);
    let value: string | null = null;
    if (link) value = link.member === null ? null : link.file.lookup(link.member, -1);
    else {
      const spans = this.valuesOf(name, at);
      if (Array.isArray(spans)) {
        const found = new Set(spans.map((s) => this.text(s, this.scopeOf(s.from) === frame.scope ? frame : PLAIN)));
        value = found.size === 1 ? ([...found][0] ?? null) : null;
      }
    }
    this.resolving.delete(key);
    if (plain) this.resolved.set(key, value);
    return value;
  }

  /** The text a span stands for, or null. */
  text(span: Span, frame: Frame = PLAIN): string | null {
    const read = this.expression(span.from, span.to, frame);
    return read && read.next === span.to ? read.value : null;
  }

  /** The expression starting at `from`: its text and where it ends. Null when it is not one that can be told. */
  expression(from: number, limit: number = this.tokens.length, frame: Frame = PLAIN): Read {
    if (depth >= DEPTH_MAX) return null;
    depth += 1;
    try {
      const read = this.joined(from, limit, frame);
      return read && read.value.length <= TEXT_MAX ? read : null;
    } finally {
      depth -= 1;
    }
  }

  private joined(from: number, limit: number, frame: Frame): Read {
    let left = this.term(from, limit, frame);
    while (left && left.next < limit && left.value.length <= TEXT_MAX) {
      const op = this.tokens[left.next]!;
      const path = this.lang === 'py' && punct(op, '/');
      if (!punct(op, '+') && !path) break;
      const right = this.term(left.next + 1, limit, frame);
      if (!right) return null;
      left = { value: path ? posix.resolve(posix.resolve(this.where.cwd, left.value), right.value) : left.value + right.value, next: right.next };
    }
    return left;
  }

  /** An operand, with `% values` applied to it. */
  private term(from: number, limit: number, frame: Frame): Read {
    const read = this.operand(from, limit, frame);
    if (!read || this.lang !== 'py' || read.next >= limit || !punct(this.tokens[read.next], '%')) return read;
    const at = read.next + 1;
    let args: Array<string | null>;
    let next: number;
    if (punct(this.tokens[at], '(')) {
      args = this.items(at).map((s) => this.text(s, frame));
      next = this.pairOf(at) + 1;
    } else {
      const one = this.operand(at, limit, frame);
      if (!one) return null;
      args = [one.value];
      next = one.next;
    }
    const value = percentFormat(read.value, args);
    return value === null ? null : { value, next };
  }

  private piece(piece: StringPiece, at: number, frame: Frame): string | null {
    if ('text' in piece) return piece.text;
    if (piece.name !== null) return this.lookup(piece.name, at, frame);
    const member = piece.expr ? memberOf(piece.expr) : null;
    return member ? this.member(member.name, member.key, at, frame) : null;
  }

  private operand(from: number, limit: number, frame: Frame): Read {
    const t = this.tokens;
    const first = t[from];
    if (!first || from >= limit) return null;
    let value: string | null = null;
    let next = from;
    if (first.kind === 'str') {
      let text = '';
      // Python joins strings written side by side.
      for (; next < limit && t[next]!.kind === 'str'; next += 1) {
        const pieces = t[next]!.pieces!.map((p) => this.piece(p, from, frame));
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
      value = this.text(this.trim({ from: from + 1, to: close }), frame);
      next = close + 1;
    } else if (first.kind === 'name') {
      const named = this.named(from, frame);
      if (!named) return null;
      value = named.value;
      next = named.next;
    }
    if (value === null) return null;
    return this.suffixes(value, next, limit, frame);
  }

  /** A name, a dotted name or a call of one that stands for text. */
  private named(from: number, frame: Frame): Read {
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
    const arg = (span: Span | undefined) => (span ? this.text(span, frame) : null);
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
        const texts = args.map((a) => this.text(a, frame));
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
    const key = t[next + 1];
    if (punct(t[next], '[') && (key?.kind === 'str' || key?.kind === 'num') && punct(t[next + 2], ']')) {
      const value = this.member(name, key.text, from, frame);
      return value === null ? null : { value, next: next + 3 };
    }
    if (punct(t[next], '.') && isName(t[next + 1]) && !punct(t[next + 2], '(')) {
      // `module.TABLE['key']`.
      const link = this.links.get(name);
      const inner = t[next + 3];
      if (link?.member === null && punct(t[next + 2], '[') && inner?.kind === 'str' && punct(t[next + 4], ']')) {
        const value = link.file.member(t[next + 1]!.text, inner.text, -1);
        return value === null ? null : { value, next: next + 5 };
      }
      const value = this.member(name, t[next + 1]!.text, from, frame);
      if (value !== null) return { value, next: next + 2 };
    }
    const value = this.lookup(name, from, frame);
    return value === null ? null : { value, next };
  }

  /** `NAME.key`, `NAME['key']` or `NAME[0]` of a module, a dict or a list. */
  member(name: string, key: string, at: number, frame: Frame = PLAIN): string | null {
    const link = this.defines(name, at) || this.binds(frame, name, at) ? null : this.links.get(name);
    if (link?.member === null) return link.file.lookup(key, -1);
    const container = this.containerOf(name, at, frame);
    if (!container) return null;
    const { file, open } = container;
    if (punct(file.tokens[open], '{')) {
      const entry = file.entries(open).find((e) => e.key === key);
      return entry ? file.text(entry.value, container.frame) : null;
    }
    const item = /^\d+$/.test(key) ? file.items(open)[Number(key)] : undefined;
    return item ? file.text(item, container.frame) : null;
  }

  /** `'…'.format(…)` with every value told; null otherwise. */
  private format(template: string, args: Span[], frame: Frame): string | null {
    const placed: Array<string | null> = [];
    const named = new Map<string, string | null>();
    for (const span of args) {
      if (isName(this.tokens[span.from]) && punct(this.tokens[span.from + 1], '=')) named.set(this.tokens[span.from]!.text, this.text({ from: span.from + 2, to: span.to }, frame));
      else placed.push(this.text(span, frame));
    }
    return braceFormat(template, placed, named);
  }

  private suffixes(start: string, from: number, limit: number, frame: Frame): Read {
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
      else if (method === 'format' && called && this.lang === 'py') {
        const formatted = this.format(value, args, frame);
        if (formatted === null) return null;
        value = formatted;
      } else if (method === 'join' && this.lang === 'py' && args.length === 1) {
        const list = this.containerAt(args[0]!, frame);
        const parts = list && list.file.items(list.open).map((s) => list.file.text(s, list.frame));
        if (!parts?.every((p): p is string => p !== null)) return null;
        value = parts.join(value);
      } else if (method === 'joinpath' || method === 'with_name') {
        const parts = args.map((a) => this.text(a, frame));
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

  /** Whether token `i` is under `if __name__ == '__main__':`, which only a direct run reaches. */
  inMain(i: number): boolean {
    this.main ??= this.findMain();
    return i >= this.main.from && i < this.main.to;
  }

  private findMain(): Span {
    const t = this.tokens;
    const from = t.findIndex((token, n) => token.text === 'if' && token.indent === 0 && t[n + 1]?.text === '__name__');
    if (from < 0) return { from: 0, to: 0 };
    let to = this.endOf(from, []) + 1;
    while (to < t.length && (t[to]!.kind === 'nl' || t[to]!.indent > 0)) to += 1;
    return { from, to };
  }
}

/** The text a bound value is, or null. */
function textOf(bound: Bound): string | null {
  if (!bound) return null;
  if ('text' in bound) return bound.text;
  return 'span' in bound ? bound.file.text(bound.span, bound.frame) : null;
}
