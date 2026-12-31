/**
 * Splitting Python and JavaScript source into tokens, for the inventory to read
 * without running it (source-read.ts). Comments are dropped, so nothing is ever
 * taken from one, and a string carries the text the program would have: escapes
 * applied, line ends made `\n`. Where that cannot be told, the string says so.
 */

export type SourceLanguage = 'py' | 'js';

export const languageOf = (path: string): SourceLanguage | null =>
  /\.pyw?$/i.test(path) ? 'py' : /\.(c|m)?(j|t)sx?$/i.test(path) ? 'js' : null;

/** A piece of a string: text as written, or a value put into it (`name` null: not a plain name). */
export type StringPiece = { text: string } | { name: string | null; expr?: string };

export interface Token {
  kind: 'str' | 'name' | 'num' | 'punct' | 'nl';
  /** Name or punctuation as written; for a string, its text when it has no value put into it. */
  text: string;
  /** Strings only. */
  pieces?: StringPiece[];
  line: number;
  /** Spaces before the first token of its line. */
  indent: number;
  /** Brackets open around it. */
  depth: number;
}

const PY_PREFIX = /^(?:[rRbBuUfF]|[rR][bBfF]|[bBfF][rR])$/;
const NAME_START = /[\p{L}_$]/u;
const NAME_CHAR = /[\p{L}\p{N}_$]/u;
const PUNCT = ['===', '!==', '**=', '//=', '...', '=>', '==', '!=', '<=', '>=', '+=', '-=', '*=', '/=', '&&', '||', '??', '?.', '->', ':=', '//', '**'];
/** After these a `/` in JavaScript starts a pattern, not a division. */
const BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'of', 'in', 'delete', 'void', 'throw', 'new', 'else', 'do', 'await', 'yield']);

const SIMPLE_ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', a: '\u0007', b: '\b', f: '\f', v: '\u000b', '\\': '\\', "'": "'", '"': '"', '`': '`' };

/** The text of an escape at `src[at]` (the backslash), and where reading goes on. Null text: unknown here. */
function escapeAt(src: string, at: number, lang: SourceLanguage): { text: string | null; next: number } {
  const c = src[at + 1] ?? '';
  if (c === '\n') return { text: '', next: at + 2 };
  if (c in SIMPLE_ESCAPES) return { text: SIMPLE_ESCAPES[c]!, next: at + 2 };
  const hex = (start: number, length: number) => {
    const digits = src.slice(start, start + length);
    return digits.length === length && /^[0-9a-fA-F]+$/.test(digits) ? String.fromCodePoint(parseInt(digits, 16)) : null;
  };
  if (c === 'x') return { text: hex(at + 2, 2), next: at + 4 };
  if (c === 'u' && lang === 'js' && src[at + 2] === '{') {
    const end = src.indexOf('}', at + 3);
    const code = end < 0 ? NaN : parseInt(src.slice(at + 3, end), 16);
    return { text: code <= 0x10ffff ? String.fromCodePoint(code) : null, next: end < 0 ? at + 2 : end + 1 };
  }
  if (c === 'u') return { text: hex(at + 2, 4), next: at + 6 };
  if (c === 'U' && lang === 'py') return { text: hex(at + 2, 8), next: at + 10 };
  if (c === 'N' && lang === 'py') return { text: null, next: at + 2 };
  if (/[0-7]/.test(c)) {
    const digits = /^[0-7]{1,3}/.exec(src.slice(at + 1, at + 4))![0];
    return { text: String.fromCodePoint(parseInt(digits, 8)), next: at + 1 + digits.length };
  }
  // Python keeps an unknown escape as it is written; JavaScript drops the backslash.
  return { text: lang === 'py' ? `\\${c}` : c, next: at + 2 };
}

/** The name a `{…}` or `${…}` puts in, when it is a plain one with nothing done to it. */
const plainName = (expr: string): string | null => (/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(expr.trim()) ? expr.trim() : null);

/** `a.b`, `a['b']` or `a[0]`: one step into a named thing, which may still be told. */
const MEMBER = /^([A-Za-z_$][\w$]*)\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*(['"])([\w $.-]*)\3\s*\]|\[\s*(\d+)\s*\])$/;
export const memberOf = (expr: string): { name: string; key: string } | null => {
  const m = MEMBER.exec(expr.trim());
  return m ? { name: m[1]!, key: m[2] ?? m[4] ?? m[5]! } : null;
};

/** Where the bracket opened before `at` closes, skipping quoted text. */
function closingBrace(src: string, at: number): number {
  let depth = 1;
  for (let i = at; i < src.length; i += 1) {
    const c = src[i]!;
    if (c === "'" || c === '"' || c === '`') {
      for (i += 1; i < src.length && src[i] !== c; i += 1) if (src[i] === '\\') i += 1;
    } else if (c === '{') depth += 1;
    else if (c === '}' && (depth -= 1) === 0) return i;
  }
  return -1;
}

function readString(src: string, at: number, quote: string, prefix: string, lang: SourceLanguage): { pieces: StringPiece[]; next: number } {
  const raw = /r/i.test(prefix);
  const formatted = /f/i.test(prefix);
  const template = quote === '`';
  const pieces: StringPiece[] = [];
  let text = '';
  const flush = () => {
    if (text) pieces.push({ text });
    text = '';
  };
  let i = at + quote.length;
  while (i < src.length && !src.startsWith(quote, i)) {
    const c = src[i]!;
    if (c === '\\' && !raw) {
      const escape = escapeAt(src, i, lang);
      if (escape.text === null) {
        flush();
        pieces.push({ name: null });
      } else text += escape.text;
      i = escape.next;
    } else if (c === '\\') {
      // A raw string keeps both characters, and the pair cannot end it.
      text += src.slice(i, i + 2);
      i += 2;
    } else if ((formatted && c === '{' && src[i + 1] !== '{') || (template && c === '$' && src[i + 1] === '{')) {
      const start = i + (template ? 2 : 1);
      const end = closingBrace(src, start);
      if (end < 0) return { pieces: [{ name: null }], next: src.length };
      flush();
      const expr = src.slice(start, end);
      pieces.push({ name: plainName(expr), expr });
      i = end + 1;
    } else if (formatted && (c === '{' || c === '}') && src[i + 1] === c) {
      text += c;
      i += 2;
    } else {
      text += c;
      i += 1;
    }
  }
  flush();
  return { pieces, next: i + quote.length };
}

/** Where a `/pattern/` starting at `at` ends. */
function regexEnd(src: string, at: number): number {
  let inClass = false;
  for (let i = at + 1; i < src.length && src[i] !== '\n'; i += 1) {
    if (src[i] === '\\') i += 1;
    else if (src[i] === '[') inClass = true;
    else if (src[i] === ']') inClass = false;
    else if (src[i] === '/' && !inClass) return i + 1;
  }
  return at + 1;
}

export function tokenize(source: string, lang: SourceLanguage): Token[] {
  const src = source.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
  const tokens: Token[] = [];
  let line = 1;
  let indent = 0;
  let depth = 0;
  let lineStart = true;
  let i = 0;
  const push = (kind: Token['kind'], text: string, extra: Partial<Token> = {}) => {
    tokens.push({ kind, text, line, indent, depth, ...extra });
    lineStart = false;
  };
  const lines = (from: number, to: number) => {
    for (let j = from; j < to; j += 1) if (src[j] === '\n') line += 1;
  };
  while (i < src.length) {
    const c = src[i]!;
    if (lineStart && depth === 0 && (c === ' ' || c === '\t')) {
      indent += c === '\t' ? 8 : 1;
      i += 1;
    } else if (c === '\n') {
      if (depth === 0 && tokens.length && tokens[tokens.length - 1]!.kind !== 'nl') push('nl', '\n');
      line += 1;
      i += 1;
      if (depth === 0) {
        lineStart = true;
        indent = 0;
      }
    } else if (c === ' ' || c === '\t' || c === '\f') {
      i += 1;
    } else if (c === '\\' && src[i + 1] === '\n') {
      line += 1;
      i += 2;
    } else if (lang === 'py' ? c === '#' : c === '#' && i === 0) {
      while (i < src.length && src[i] !== '\n') i += 1;
    } else if (lang === 'js' && c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
    } else if (lang === 'js' && c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const next = end < 0 ? src.length : end + 2;
      lines(i, next);
      i = next;
    } else if (NAME_START.test(c)) {
      let j = i + 1;
      while (j < src.length && NAME_CHAR.test(src[j]!)) j += 1;
      const word = src.slice(i, j);
      const quote = src[j];
      if (lang === 'py' && PY_PREFIX.test(word) && (quote === "'" || quote === '"')) {
        i = string(j, word);
      } else {
        push('name', word);
        i = j;
      }
    } else if (c === "'" || c === '"' || (lang === 'js' && c === '`')) {
      i = string(i, '');
    } else if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < src.length && /[0-9a-zA-Z_.]/.test(src[j]!)) j += 1;
      push('num', src.slice(i, j));
      i = j;
    } else if (lang === 'js' && c === '/' && startsRegex(tokens[tokens.length - 1])) {
      i = regexEnd(src, i);
      push('punct', '/re/');
    } else {
      const op = PUNCT.find((p) => src.startsWith(p, i) && !(lang === 'js' && p === '//')) ?? c;
      // In JavaScript a brace is a block, so lines inside one still end statements.
      const braces = lang === 'py';
      if (op === ')' || op === ']' || (braces && op === '}')) depth = Math.max(0, depth - 1);
      push('punct', op);
      if (op === '(' || op === '[' || (braces && op === '{')) depth += 1;
      i += op.length;
    }
  }
  push('nl', '\n');
  return tokens;

  function string(at: number, prefix: string): number {
    const q = src[at]!;
    const quote = q !== '`' && src.startsWith(q.repeat(3), at) && lang === 'py' ? q.repeat(3) : q;
    const read = readString(src, at, quote, prefix, lang);
    const fixed = read.pieces.every((p) => 'text' in p);
    push('str', fixed ? read.pieces.map((p) => ('text' in p ? p.text : '')).join('') : '', { pieces: read.pieces });
    lines(at, read.next);
    return read.next;
  }
}

function startsRegex(prev: Token | undefined): boolean {
  if (!prev || prev.kind === 'nl') return true;
  if (prev.kind === 'name') return BEFORE_REGEX.has(prev.text);
  return prev.kind === 'punct' && ![')', ']', '}'].includes(prev.text);
}
