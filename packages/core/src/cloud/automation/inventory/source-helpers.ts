/**
 * Following a value through helpers: when a function writes the path, or sends
 * the query, it was given, the text is at the places that call it.
 */
import { posix } from 'node:path';
import type { Call, SourceFile, SourceFunction, Span } from './source-model.js';

export interface Helper {
  file: SourceFile;
  fn: SourceFunction;
  /** Which parameter carries the value. */
  param: number;
}

export interface CallSite {
  file: SourceFile;
  call: Call;
}

/** The argument a call gives parameter `index` of `fn`; null when it gives none. */
export function argumentFor(call: Call, fn: SourceFunction, index: number): Span | null {
  const name = fn.params[index];
  const keyword = call.args.find((a) => a.keyword === name);
  if (keyword) return keyword;
  const placed = call.args[index];
  return placed && !placed.keyword ? placed : null;
}

/** The parameter of the enclosing function that `span` is, and nothing else; -1 otherwise. */
export function paramIndex(file: SourceFile, span: Span): { fn: SourceFunction; index: number } | null {
  if (span.to !== span.from + 1) return null;
  const token = file.tokens[span.from]!;
  const fn = file.functionAt(span.from);
  if (token.kind !== 'name' || !fn || file.valuesOf(token.text, span.from) !== 'param') return null;
  const index = fn.params.indexOf(token.text);
  return index < 0 ? null : { fn, index };
}

const moduleName = (path: string): string => posix.basename(path).replace(/\.[^.]+$/, '');

/** Whether `file` names the module at `path`, so `module.helper(…)` there means this one. */
function imports(file: SourceFile, path: string): boolean {
  const name = moduleName(path);
  return file.tokens.some((t) => (t.kind === 'name' && t.text === name) || (t.kind === 'str' && moduleName(t.text) === name && t.text.startsWith('.')));
}

export function callSites(files: readonly SourceFile[], helper: Helper): CallSite[] {
  const name = helper.fn.name;
  return files.flatMap((file) => {
    const same = file === helper.file;
    if (!same && !imports(file, helper.file.path)) return [];
    return file.calls
      .filter((call) => call.callee === name || (call.callee.endsWith(`.${name}`) && !(same && !call.callee.startsWith('self.'))))
      .map((call) => ({ file, call }));
  });
}

/**
 * Every call that reaches one of `helpers`, directly or through another
 * function that passes its own parameter on. `visit` gets the calls whose value
 * is not such a parameter.
 */
export function followHelpers<T extends Helper>(
  files: readonly SourceFile[],
  helpers: T[],
  visit: (site: CallSite, value: Span | null, helper: T) => void,
  carry: (site: CallSite, helper: T) => Partial<T>,
): void {
  const done = new Set<string>();
  const queue = [...helpers];
  while (queue.length) {
    const helper = queue.shift()!;
    const key = `${helper.file.path}:${helper.fn.name}:${helper.param}`;
    if (done.has(key)) continue;
    done.add(key);
    for (const site of callSites(files, helper)) {
      const value = argumentFor(site.call, helper.fn, helper.param);
      const outer = value && paramIndex(site.file, value);
      if (outer) queue.push({ ...helper, ...carry(site, helper), file: site.file, fn: outer.fn, param: outer.index });
      else visit(site, value, helper);
    }
  }
}
