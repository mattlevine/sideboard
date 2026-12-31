/**
 * Where each name of a file is given a value, and which are written again after
 * (`sql = sql + ' limit 1'`), so that what a name was first given is not taken
 * for what the code sends.
 */
import { isName, punct, type Loop, type SourceShape, type Span } from './source-shape.js';

/** A rewrite that only trims. `always`: it happens on every way through, so the trimmed text is what goes. */
export interface Trim {
  apply: (text: string) => string;
  always: boolean;
}

export interface Given {
  /** `scope:name` → where each value given to it is written; null when one is not a plain assignment. */
  values: Map<string, Span[] | null>;
  /** `scope:name` given a value by a statement: a parameter or loop item of that name no longer holds. */
  written: Set<string>;
  /** `scope:name` written from what it held, so no single value given to it is what it is later. */
  changed: Set<string>;
  trimmed: Map<string, Trim[]>;
  /** Names a function changes from outside (`global`, `nonlocal`). */
  everywhere: Set<string>;
  /** Names a list or dict is added to, so it holds more than was written out. */
  grown: Set<string>;
}

const DECLARE = new Set(['const', 'let', 'var', 'export']);
const COMBINE = new Set(['+=', '-=', '*=', '/=', '**=', '//=']);
/** Written as two tokens with `=`. */
const BEFORE_EQUALS = new Set(['||', '??', '&&', '%', '|', '&', '^']);
/** Words whose `:` opens a block, not an annotation. */
const BLOCKS = new Set(['else', 'try', 'finally', 'except']);
const GROWS = new Set(['append', 'extend', 'insert', 'update', 'setdefault', 'push', 'unshift', 'splice']);
/** Blocks that run whenever the code around them does, or each time round. */
const RUNS = new Set(['def', 'async', 'for', 'with']);
const TRIMS: Record<string, Trim['apply']> = {
  strip: (s) => s.trim(),
  trim: (s) => s.trim(),
  lstrip: (s) => s.trimStart(),
  trimStart: (s) => s.trimStart(),
  rstrip: (s) => s.trimEnd(),
  trimEnd: (s) => s.trimEnd(),
};

export function findGiven(shape: SourceShape, scopeOf: (i: number) => number, loops: readonly Loop[]): Given {
  const t = shape.tokens;
  const out: Given = { values: new Map(), written: new Set(), changed: new Set(), trimmed: new Map(), everywhere: new Set(), grown: new Set() };
  const note = (scope: number, name: string, span: Span | null) => {
    const key = `${scope}:${name}`;
    const seen = out.values.get(key);
    if (seen === null) return;
    out.values.set(key, span ? [...(seen ?? []), span] : null);
  };
  /** Changed from inside a function: the value at the top of the file no longer holds. */
  const spoil: string[] = [];
  const mentions = (span: Span, name: string) =>
    t.slice(span.from, span.to).some((x) => (x.kind === 'name' && x.text === name) || x.pieces?.some((p) => 'name' in p && (p.name === name || (p.expr ?? '').split(/\W+/).includes(name))));
  const augmented = (i: number) => COMBINE.has(t[i]?.text ?? '') || (BEFORE_EQUALS.has(t[i]?.text ?? '') && punct(t[i + 1], '='));
  /** Whether the Python statement starting at `i` is under no condition. */
  const unconditional = (i: number): boolean => {
    const own = t[i]!;
    if (shape.lang !== 'py' || (i > 0 && t[i - 1]!.kind !== 'nl')) return false;
    for (let j = i - 1; own.indent > 0 && j >= 0; j -= 1) {
      if (t[j]!.indent < own.indent && t[j]!.kind !== 'nl' && (j === 0 || t[j - 1]!.kind === 'nl')) return RUNS.has(t[j]!.text);
    }
    return true;
  };
  /** Trimming alone, `name = name.strip()`, or null. */
  const trimOf = (span: Span, name: string): Trim['apply'] | null => {
    const word = t.slice(span.from, span.to).map((x) => x.text);
    return word.length === 5 && word[0] === name && word[1] === '.' && word[3] === '(' && word[4] === ')' ? (TRIMS[word[2]!] ?? null) : null;
  };
  const write = (key: string, name: string, value: Span) => {
    const trim = trimOf(value, name);
    if (trim) {
      out.trimmed.set(key, [...(out.trimmed.get(key) ?? []), { apply: trim, always: unconditional(value.from - 2) }]);
      return;
    }
    // The first value of a name is not a change to one it was passed.
    out.written.add(key);
    if (mentions(value, name)) out.changed.add(key);
  };

  for (let i = 0; i < t.length; i += 1) {
    if (!isName(t[i])) continue;
    const name = t[i]!.text;
    const [prev, next] = [t[i - 1], t[i + 1]];
    const scope = scopeOf(i);
    const key = `${scope}:${name}`;
    const declared = prev?.kind === 'name' && DECLARE.has(prev.text);
    const starts = !prev || prev.kind === 'nl' || punct(prev, ';') || punct(prev, '{') || declared;
    const member = punct(prev, '.');
    if (!member && punct(next, '[')) {
      const after = shape.pairOf(i + 1) + 1;
      if (punct(t[after], '=') || augmented(after)) out.grown.add(name);
    } else if (punct(next, '.') && GROWS.has(t[i + 2]?.text ?? '') && punct(t[i + 3], '(')) out.grown.add(name);
    if (isName(prev, 'global') || isName(prev, 'nonlocal')) {
      spoil.push(name);
      out.everywhere.add(name);
    } else if (isName(prev, 'for') || isName(prev, 'as') || (isName(prev) && isName(next, 'of'))) {
      note(scope, name, null);
      // `with … as name` gives it another value.
      if (prev!.text === 'as' && shape.lang === 'py') out.written.add(key);
    }
    else if (augmented(i + 1) || punct(next, ':=')) {
      note(scope, name, null);
      spoil.push(name);
      out.written.add(key);
      out.changed.add(key);
    } else if (punct(next, '=') && !member) {
      const value = { from: i + 2, to: shape.endOf(i + 2) };
      // `name: str = …` writes `name`, not `str`.
      const annotated = shape.lang === 'py' && punct(prev, ':') && isName(t[i - 2]) && !BLOCKS.has(t[i - 2]!.text) && (!t[i - 3] || t[i - 3]!.kind === 'nl');
      if (annotated) write(`${scope}:${t[i - 2]!.text}`, t[i - 2]!.text, value);
      if (t[i]!.depth === 0) {
        // After anything else (`if x: name = …`, `a, name = …`) it may or may not be given.
        note(scope, name, starts ? value : null);
        if (shape.lang === 'js' && !declared && scope >= 0) spoil.push(name);
        write(key, name, value);
        // Inside brackets Python's `=` names an argument; JavaScript's assigns, except as a parameter's default.
      } else if (shape.lang === 'js' && !punct(prev, '(') && !punct(prev, ',')) write(key, name, value);
    } else if (starts && punct(next, ',') && shape.lang === 'py') {
      note(scope, name, null);
      const equals = shape.endOf(i, [';', '=']);
      if (punct(t[equals], '=')) write(key, name, { from: equals + 1, to: shape.endOf(equals + 1, [';']) });
    }
  }
  for (const loop of loops) for (const { name } of loop.names) note(scopeOf(loop.body.from), name, null);
  for (const name of spoil) if (out.values.has(`-1:${name}`)) out.values.set(`-1:${name}`, null);
  return out;
}

/** A parameter's or loop item's text as it is sent; null when the code that has it writes it again. */
export function sentText(given: Given, scope: number, name: string, value: string): string | null {
  const key = `${scope}:${name}`;
  if (given.written.has(key) || given.everywhere.has(name)) return null;
  let sent = value;
  for (const { apply, always } of given.trimmed.get(key) ?? []) {
    const next = apply(sent);
    if (next !== sent && !always) return null;
    sent = next;
  }
  return sent;
}
