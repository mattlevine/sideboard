/**
 * One source file as the inventory reads it: its functions, calls and names,
 * and the text an expression stands for when that is fixed. Nothing is run.
 * Whatever cannot be told is null, so the caller says so instead of guessing.
 */
import { posix } from 'node:path';
import { tokenize, type SourceLanguage, type Token } from './source-lex.js';

export interface Span {
  from: number;
  to: number;
}

export interface SourceFunction extends Span {
  name: string;
  params: string[];
}

export interface Argument extends Span {
  /** Python `name=value`; null when passed by place. */
  keyword: string | null;
}

export interface Call {
  /** `os.path.join`; a method of an expression is `.write_text`. */
  callee: string;
  /** What the method is called on, when the callee starts with a dot or a name. */
  receiver: Span | null;
  args: Argument[];
  at: number;
  line: number;
}

export interface Where {
  /** The Mac home folder. */
  home: string;
  /** Where the job runs: relative paths start here. */
  cwd: string;
}

const OPEN = new Set(['(', '[', '{']);
const CLOSE = new Set([')', ']', '}']);
const DECLARE = new Set(['const', 'let', 'var', 'export']);
const NOT_A_CALL = new Set(['if', 'for', 'while', 'switch', 'return', 'and', 'or', 'not', 'in', 'def', 'class', 'function', 'catch', 'elif', 'with', 'assert', 'await']);

const punct = (t: Token | undefined, text: string) => t?.kind === 'punct' && t.text === text;
const isName = (t: Token | undefined, text?: string) => t?.kind === 'name' && (text === undefined || t.text === text);

export class SourceFile {
  readonly tokens: Token[];
  readonly functions: SourceFunction[];
  readonly calls: Call[];
  /** Bracket at index → the index it pairs with. */
  private readonly pairs = new Map<number, number>();
  /** `scope:name` → where each value given to it is written; null when one is not a plain assignment. */
  private readonly values = new Map<string, Span[] | null>();
  private readonly resolving = new Set<string>();

  constructor(
    readonly path: string,
    text: string,
    readonly lang: SourceLanguage,
    readonly where: Where,
  ) {
    this.tokens = tokenize(text, lang);
    this.pairBrackets();
    this.functions = this.findFunctions();
    this.findValues();
    this.calls = this.findCalls();
  }

  private pairBrackets(): void {
    const open: number[] = [];
    this.tokens.forEach((t, i) => {
      if (t.kind !== 'punct') return;
      if (OPEN.has(t.text)) open.push(i);
      else if (CLOSE.has(t.text)) {
        const from = open.pop();
        if (from === undefined) return;
        this.pairs.set(from, i);
        this.pairs.set(i, from);
      }
    });
  }

  pairOf(i: number): number {
    return this.pairs.get(i) ?? this.tokens.length - 1;
  }

  /** The end of the statement or item that starts at `from`: a line end, `;` or `,` outside brackets. */
  endOf(from: number, stops: readonly string[] = [';', ',']): number {
    let i = from;
    for (; i < this.tokens.length; i += 1) {
      const t = this.tokens[i]!;
      if (t.kind === 'nl') break;
      if (t.kind !== 'punct') continue;
      if (OPEN.has(t.text)) i = this.pairOf(i);
      else if (CLOSE.has(t.text) || stops.includes(t.text)) break;
    }
    return i;
  }

  /** The parts of a bracket, split at its commas. */
  items(open: number): Span[] {
    const close = this.pairOf(open);
    const out: Span[] = [];
    let from = open + 1;
    for (let i = open + 1; i <= close; i += 1) {
      const t = this.tokens[i];
      if (i < close && t?.kind === 'punct' && OPEN.has(t.text)) i = this.pairOf(i);
      else if (i === close || punct(t, ',')) {
        const span = this.trim({ from, to: i });
        if (span.to > span.from) out.push(span);
        from = i + 1;
      }
    }
    return out;
  }

  private trim(span: Span): Span {
    let { from, to } = span;
    while (from < to && this.tokens[from]!.kind === 'nl') from += 1;
    while (to > from && this.tokens[to - 1]!.kind === 'nl') to -= 1;
    return { from, to };
  }

  private argument(span: Span): Argument {
    const named = this.lang === 'py' && isName(this.tokens[span.from]) && punct(this.tokens[span.from + 1], '=');
    return named ? { keyword: this.tokens[span.from]!.text, from: span.from + 2, to: span.to } : { keyword: null, ...span };
  }

  private findFunctions(): SourceFunction[] {
    const t = this.tokens;
    const out: SourceFunction[] = [];
    const params = (open: number) =>
      this.items(open).flatMap((item) => {
        const first = t.slice(item.from, item.to).find((token) => token.kind === 'name');
        return first && first.text !== 'self' ? [first.text] : [];
      });
    for (let i = 0; i < t.length; i += 1) {
      if (this.lang === 'py') {
        if (!isName(t[i], 'def') || !isName(t[i + 1]) || !punct(t[i + 2], '(')) continue;
        const from = this.pairOf(i + 2) + 1;
        // The body is the rest of that line and whatever is indented under it.
        let to = this.endOf(from, []) + 1;
        while (to < t.length && (t[to]!.kind === 'nl' || t[to]!.indent > t[i]!.indent)) to += 1;
        out.push({ name: t[i + 1]!.text, params: params(i + 2), from, to });
        continue;
      }
      // `function name(a) {…}`, `const name = (a) => …`, `name = async function (a) {…}`.
      let name: string | null = null;
      let open = -1;
      if (isName(t[i], 'function') && isName(t[i + 1]) && punct(t[i + 2], '(')) {
        name = t[i + 1]!.text;
        open = i + 2;
      } else if (isName(t[i]) && punct(t[i + 1], '=')) {
        let j = i + 2;
        while (isName(t[j], 'async') || isName(t[j], 'function')) j += 1;
        if (punct(t[j], '(') && (isName(t[j - 1], 'function') || punct(t[this.pairOf(j) + 1], '=>'))) {
          name = t[i]!.text;
          open = j;
        }
      }
      if (!name || open < 0) continue;
      let body = this.pairOf(open) + 1;
      if (punct(t[body], '=>')) body += 1;
      const to = punct(t[body], '{') ? this.pairOf(body) : this.endOf(body);
      out.push({ name, params: params(open), from: body, to });
    }
    return out;
  }

  /** The innermost function holding token `i`; null at the top of the file. */
  functionAt(i: number): SourceFunction | null {
    let best: SourceFunction | null = null;
    for (const fn of this.functions) if (i >= fn.from && i < fn.to && (!best || fn.from > best.from)) best = fn;
    return best;
  }

  private scopeOf(i: number): number {
    const fn = this.functionAt(i);
    return fn ? this.functions.indexOf(fn) : -1;
  }

  private findValues(): void {
    const t = this.tokens;
    const note = (i: number, span: Span | null) => {
      const key = `${this.scopeOf(i)}:${t[i]!.text}`;
      const seen = this.values.get(key);
      if (seen === null) return;
      if (!span) this.values.set(key, null);
      else this.values.set(key, [...(seen ?? []), span]);
    };
    for (let i = 0; i < t.length; i += 1) {
      if (!isName(t[i])) continue;
      const prev = t[i - 1];
      const starts = !prev || prev.kind === 'nl' || punct(prev, ';') || punct(prev, '{') || (prev.kind === 'name' && DECLARE.has(prev.text));
      const next = t[i + 1];
      if (isName(prev, 'for') || isName(prev, 'as') || (isName(prev) && isName(next, 'of'))) note(i, null);
      else if (starts && punct(next, '=') && t[i]!.depth === 0) note(i, { from: i + 2, to: this.endOf(i + 2) });
      else if (starts && next?.kind === 'punct' && ['+=', '-=', '*=', '/='].includes(next.text)) note(i, null);
      else if (starts && punct(next, ',') && this.lang === 'py') note(i, null);
    }
  }

  private findCalls(): Call[] {
    const t = this.tokens;
    const calls: Call[] = [];
    for (let i = 0; i < t.length; i += 1) {
      if (!isName(t[i]) || !punct(t[i + 1], '(') || NOT_A_CALL.has(t[i]!.text)) continue;
      if (isName(t[i - 1], 'def') || isName(t[i - 1], 'function')) continue;
      let from = i;
      let callee = t[i]!.text;
      let receiver: Span | null = null;
      while (punct(t[from - 1], '.') || punct(t[from - 1], '?.')) {
        const dot = from - 1;
        if (isName(t[dot - 1])) {
          from = dot - 1;
          callee = `${t[from]!.text}.${callee}`;
          receiver ??= { from, to: dot };
          if (receiver.from > from) receiver = { from, to: receiver.to };
          continue;
        }
        const start = this.primaryStart(dot - 1);
        receiver = { from: start, to: receiver ? receiver.to : dot };
        callee = `.${callee}`;
        break;
      }
      calls.push({ callee, receiver, args: this.items(i + 1).map((s) => this.argument(s)), at: i, line: t[i]!.line });
    }
    return calls;
  }

  /** Where the value ending at token `i` starts: a bracketed one, with whatever names lead to it. */
  private primaryStart(i: number): number {
    const t = this.tokens;
    let at = i;
    while (at > 0) {
      if (t[at]!.kind === 'punct' && CLOSE.has(t[at]!.text)) {
        at = this.pairOf(at);
        if (isName(t[at - 1])) at -= 1;
        else if (t[at - 1]?.kind === 'punct' && CLOSE.has(t[at - 1]!.text)) at -= 1;
        else return at;
      } else if (punct(t[at - 1], '.')) at -= 2;
      else return at;
    }
    return at;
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
    if (this.resolving.has(key)) return null;
    this.resolving.add(key);
    const found = new Set(spans.map((s) => this.text(s)));
    this.resolving.delete(key);
    return found.size === 1 ? ([...found][0] ?? null) : null;
  }

  /** The text a span stands for, or null. */
  text(span: Span): string | null {
    const read = this.expression(span.from, span.to);
    return read && read.next === span.to ? read.value : null;
  }

  /** The expression starting at `from`: its text and where it ends. Null when it is not one that can be told. */
  expression(from: number, limit: number = this.tokens.length): { value: string; next: number } | null {
    let left = this.operand(from, limit);
    while (left && left.next < limit) {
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
