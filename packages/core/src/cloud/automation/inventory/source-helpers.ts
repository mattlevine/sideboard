/**
 * Every way the program reaches a piece of code: through the calls of the
 * function it is in, and the items of the loops around it. So a value a helper
 * is given, or a loop goes through, is read at each.
 */
import { posix } from 'node:path';
import { PLAIN, type Bound, type Frame } from './source-frames.js';
import type { Call, Loop, SourceFile, SourceFunction, Span } from './source-model.js';

interface CallSite {
  file: SourceFile;
  call: Call;
}

export interface Ways {
  frames: Frame[];
  /** In a function nothing calls, or only a direct run of its file does. */
  dead: boolean;
}

/** More ways than this are not told apart: what depends on them is unread. */
const WAYS_MAX = 200;
const CALLS_DEEP = 6;

/** The argument a call gives parameter `index` of `fn`; null when it gives none. */
export function argumentFor(call: Call, fn: SourceFunction, index: number): Span | null {
  const name = fn.params[index];
  const keyword = call.args.find((a) => a.keyword === name);
  if (keyword) return keyword;
  const placed = call.args[index];
  return placed && !placed.keyword ? placed : null;
}

const moduleName = (path: string): string => posix.basename(path).replace(/\.[^.]+$/, '');

/** Whether `file` names the module at `path`, so `module.helper(…)` there means this one. */
function imports(file: SourceFile, path: string): boolean {
  const name = moduleName(path);
  return file.tokens.some((t) => (t.kind === 'name' && t.text === name) || (t.kind === 'str' && moduleName(t.text) === name && t.text.startsWith('.')));
}

function callSites(files: readonly SourceFile[], home: SourceFile, fn: SourceFunction): CallSite[] {
  const name = fn.name;
  return files.flatMap((file) => {
    const same = file === home;
    if (!same && !imports(file, home.path)) return [];
    return file.calls
      .filter((call) => {
        const link = file.linked(call.callee);
        if (link?.file === home && link.member === name) return true;
        return call.callee === name || (call.callee.endsWith(`.${name}`) && !(same && !call.callee.startsWith('self.')));
      })
      .map((call) => ({ file, call }));
  });
}

/** Named somewhere other than where it is defined: it may be called in a way not read. */
const referred = (files: readonly SourceFile[], name: string): boolean =>
  files.some((f) => f.tokens.some((t, i) => t.kind === 'name' && t.text === name && !['def', 'function'].includes(f.tokens[i - 1]?.text ?? '')));

/** What a loop's items are, when they are written out. */
function rows(file: SourceFile, loop: Loop, frame: Frame): Bound[] | null {
  const t = file.tokens;
  let { from, to } = loop.over;
  let part: 'items' | 'keys' | 'values' | null = null;
  let numbered = false;
  const word = (i: number) => t[i]?.text ?? '';
  if (word(from) === 'enumerate' && word(from + 1) === '(') {
    numbered = true;
    const first = file.items(from + 1)[0];
    if (!first) return null;
    ({ from, to } = first);
  } else if (word(from) === 'Object' && ['entries', 'keys', 'values'].includes(word(from + 2)) && word(from + 3) === '(') {
    part = word(from + 2) === 'entries' ? 'items' : (word(from + 2) as 'keys' | 'values');
    const first = file.items(from + 3)[0];
    if (!first) return null;
    ({ from, to } = first);
  } else if (word(to - 1) === ')' && word(to - 2) === '(' && ['items', 'keys', 'values'].includes(word(to - 3)) && word(to - 4) === '.') {
    part = word(to - 3) as 'items' | 'keys' | 'values';
    to -= 4;
  }
  const container = file.containerAt({ from, to }, frame);
  if (!container) return null;
  const { file: at, open } = container;
  const bound = (span: Span): Bound => ({ file: at, span, frame: container.frame });
  const entries = at.tokens[open]!.text === '{' && (part !== null || at.entries(open).length) ? at.entries(open) : null;
  const key = (e: { key: string | null; keySpan: Span }): Bound => (e.key === null ? bound(e.keySpan) : { text: e.key });
  let out: Bound[];
  if (entries) out = entries.map((e) => (part === 'items' ? { tuple: [key(e), bound(e.value)] } : part === 'values' ? bound(e.value) : key(e)));
  else out = at.items(open).map(bound);
  return numbered ? out.map((row) => ({ tuple: [null, row] })) : out;
}

const addedTo = (file: SourceFile, loop: Loop): boolean => file.tokens.slice(loop.over.from, loop.over.to).some((t) => t.kind === 'name' && file.isGrown(t.text));

/** The part of a loop's item that `key` names. */
function partOf(row: Bound, key: number | string | null): Bound {
  if (key === null || !row) return row;
  if ('tuple' in row) return typeof key === 'number' ? (row.tuple[key] ?? null) : null;
  if (!('span' in row)) return null;
  const container = row.file.containerAt(row.span, row.frame);
  if (!container) return null;
  const { file, open } = container;
  const span = typeof key === 'number' ? file.items(open)[key] : file.entries(open).find((e) => e.key === key)?.value;
  return span ? { file, span, frame: container.frame } : null;
}

/** `never`: whether a token is in code the job does not run. */
export function waysIn(files: readonly SourceFile[], never: (file: SourceFile, at: number) => boolean = () => false) {
  const functions = new Map<SourceFunction, Ways | null>();

  const inFunction = (file: SourceFile, fn: SourceFunction, scope: number, trail: ReadonlySet<SourceFunction>): Ways | null => {
    const had = functions.get(fn);
    if (had !== undefined) return had;
    const unknown = (): Frame => ({ file, scope, bound: new Map(fn.params.map((p) => [p, null])), site: null });
    if (trail.has(fn) || trail.size >= CALLS_DEEP) return { frames: [unknown()], dead: false };
    const all = callSites(files, file, fn).filter((s) => !(s.file === file && s.call.at >= fn.from && s.call.at < fn.to));
    const sites = all.filter((s) => !never(s.file, s.call.at));
    let out: Ways | null = sites.length ? { frames: [], dead: false } : { frames: [unknown()], dead: all.length > 0 || !referred(files, fn.name) };
    for (const site of sites) {
      const callers = to(site.file, site.call.at, new Set([...trail, fn]));
      if (!callers || !out) {
        out = null;
        break;
      }
      if (callers.dead) continue;
      for (const caller of callers.frames) {
        const bound = new Map<string, Bound>(
          fn.params.map((name, i) => {
            const given = argumentFor(site.call, fn, i);
            const fallback = fn.defaults[i];
            return [name, given ? { file: site.file, span: given, frame: caller } : fallback ? { file, span: fallback, frame: PLAIN } : null];
          }),
        );
        // A call that only hands its own arguments on is not where they came from.
        const passes = site.call.args.length > 0 && site.call.args.every((a) => a.to === a.from + 1 && caller.bound.has(site.file.tokens[a.from]!.text));
        out.frames.push({ file, scope, bound, site: (passes && caller.site) || { file: site.file.path, line: site.call.line } });
      }
      if (out.frames.length > WAYS_MAX) out = null;
    }
    if (out && !out.frames.length) out = { frames: [unknown()], dead: true };
    // Kept, so functions that call each other many times over are each worked out once.
    functions.set(fn, out);
    return out;
  };

  const to = (file: SourceFile, at: number, trail: ReadonlySet<SourceFunction> = new Set()): Ways | null => {
    const fn = file.functionAt(at);
    const scope = file.scopeAt(at);
    const base = fn ? inFunction(file, fn, scope, trail) : { frames: [{ file, scope, bound: new Map(), site: null }], dead: false };
    if (!base) return null;
    let { frames } = base;
    for (const loop of file.loops.filter((l) => at >= l.body.from && at < l.body.to && file.scopeAt(l.body.from) === scope)) {
      frames = frames.flatMap((frame) => {
        const items = rows(file, loop, frame);
        const untold = { ...frame, bound: new Map([...frame.bound, ...loop.names.map((n) => [n.name, null] as const)]) };
        if (!items?.length || items.length > WAYS_MAX) return [untold];
        const told = items.map((row) => ({ ...frame, bound: new Map([...frame.bound, ...loop.names.map((n) => [n.name, partOf(row, n.key)] as const)]) }));
        // One added to has items that are not written out.
        return addedTo(file, loop) ? [...told, untold] : told;
      });
      if (frames.length > WAYS_MAX) return null;
    }
    return { frames, dead: base.dead };
  };
  return (file: SourceFile, at: number) => to(file, at);
}
