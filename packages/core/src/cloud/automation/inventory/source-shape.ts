/**
 * The shape of one source file: its brackets, functions and calls. What the
 * names in it stand for is source-model.ts.
 */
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

export const OPEN = new Set(['(', '[', '{']);
export const CLOSE = new Set([')', ']', '}']);
const NOT_A_CALL = new Set(['if', 'for', 'while', 'switch', 'return', 'and', 'or', 'not', 'in', 'def', 'class', 'function', 'catch', 'elif', 'with', 'assert', 'await']);

export const punct = (t: Token | undefined, text: string) => t?.kind === 'punct' && t.text === text;
export const isName = (t: Token | undefined, text?: string) => t?.kind === 'name' && (text === undefined || t.text === text);

export abstract class SourceShape {
  readonly tokens: Token[];
  abstract readonly functions: SourceFunction[];
  /** Bracket at index → the index it pairs with. */
  private readonly pairs = new Map<number, number>();
  /** Token index → the function it is in, -1 for none. */
  protected scopes = new Int32Array(0);

  constructor(
    text: string,
    readonly lang: SourceLanguage,
  ) {
    this.tokens = tokenize(text, lang);
    this.pairBrackets();
  }

  protected pairBrackets(): void {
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

  /** A bracket with no partner pairs with the end when it opens, and with itself when it closes. */
  pairOf(i: number): number {
    return this.pairs.get(i) ?? (CLOSE.has(this.tokens[i]?.text ?? '') ? i : this.tokens.length - 1);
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

  protected trim(span: Span): Span {
    let { from, to } = span;
    while (from < to && this.tokens[from]!.kind === 'nl') from += 1;
    while (to > from && this.tokens[to - 1]!.kind === 'nl') to -= 1;
    return { from, to };
  }

  private argument(span: Span): Argument {
    const named = this.lang === 'py' && isName(this.tokens[span.from]) && punct(this.tokens[span.from + 1], '=');
    return named ? { keyword: this.tokens[span.from]!.text, from: span.from + 2, to: span.to } : { keyword: null, ...span };
  }

  protected findFunctions(): SourceFunction[] {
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
    return this.functions[this.scopes[i] ?? -1] ?? null;
  }

  protected scopeOf(i: number): number {
    return this.scopes[i] ?? -1;
  }

  protected findCalls(): Call[] {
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
        const open = this.pairOf(at);
        if (open >= at) return at;
        at = open;
        if (isName(t[at - 1])) at -= 1;
        else if (t[at - 1]?.kind === 'punct' && CLOSE.has(t[at - 1]!.text)) at -= 1;
        else return at;
      } else if (punct(t[at - 1], '.')) at -= 2;
      else return at;
    }
    return at;
  }
}
