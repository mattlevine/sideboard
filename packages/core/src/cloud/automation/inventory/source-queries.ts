/**
 * The database queries source files send, as fixed text, without running them.
 * The cloud sends a run's query only word for word as approved, so a text that
 * cannot be told is reported, never guessed. Only reads are listed.
 */
import { posix } from 'node:path';
import { RUN_QUERIES_CHARS, RUN_QUERIES_MAX, type RunQuery } from '../run-uses.js';
import { queryProblem } from './read-only-sql.js';
import { argumentFor, followHelpers, paramIndex, type CallSite, type Helper } from './source-helpers.js';
import type { SourceFile, Span } from './source-model.js';

export const SUPABASE_REF = /^[a-z0-9]{20}$/;
const PROJECT_URL = /projects\/([a-z0-9]{20})(?=\/|$)/g;
const ENDPOINT = '/database/query';

const SQL = [
  /^select\b[\s\S]*(\bfrom\b|\(|\bas\b)/i,
  /^select\s+\d/i,
  /^with\s+(recursive\s+)?"?\w+"?\s*(\([^)]*\)\s*)?as\s*(not\s+)?(materialized\s*)?\(/i,
  /^insert\s+into\b/i,
  /^update\s+\S+\s+set\b/i,
  /^delete\s+from\b/i,
  /^(drop|alter|create|truncate)\s+(or\s+replace\s+)?(table|view|function|index|schema|policy|role|extension|trigger|type)\b/i,
  /^(grant|revoke)\s+\w+[\s\S]*\bon\b/i,
];

const uncommented = (sql: string) => sql.replace(/^(\s+|--[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)+/, '');

export const looksLikeSql = (text: string): boolean => SQL.some((p) => p.test(uncommented(text)));

interface QueryHelper extends Helper {
  project: string | null;
  projectParam: number;
  unknown: boolean;
}

export interface QueryRead {
  queries: RunQuery[];
  /** Supabase projects the sources name. */
  projects: string[];
  notCovered: string[];
  /** Files that send a query this could read, or try to. */
  sends: boolean;
}

interface Found {
  project: string | null;
  text: string;
  at: string;
  /** The code names a project here that cannot be told, so it is not guessed. */
  unknown?: boolean;
}

const where = (file: SourceFile, line: number) => `${posix.basename(file.path)} line ${line}`;

export function projectsNamed(files: readonly SourceFile[]): string[] {
  const out = new Set<string>();
  for (const file of files) {
    for (const token of file.tokens) {
      for (const piece of token.pieces ?? []) {
        if ('text' in piece) for (const m of piece.text.matchAll(PROJECT_URL)) out.add(m[1]!);
      }
    }
  }
  return [...out];
}

/** The project a sink at token `at` sends to: in its function, else in its file. */
function sinkProject(file: SourceFile, at: number): { project: string | null; projectParam: number; unknown: boolean } {
  const fn = file.functionAt(at);
  const none = { project: null, projectParam: -1, unknown: false };
  const t = file.tokens;
  const inFn = fn ? t.map((_, i) => i).slice(fn.from, fn.to) : [];
  for (const range of [inFn, t.map((_, i) => i)]) {
    for (const i of range) {
      const pieces = t[i]!.pieces;
      const n = pieces?.findIndex((p) => 'text' in p && p.text.includes(ENDPOINT)) ?? -1;
      if (!pieces || n < 0) continue;
      const text = (pieces[n] as { text: string }).text;
      const literal = /projects\/([a-z0-9]{20})\/database\/query/.exec(text);
      if (literal) return { project: literal[1]!, projectParam: -1, unknown: false };
      const before = text.slice(0, text.indexOf(ENDPOINT));
      const put = pieces[n - 1];
      let name: string | null = null;
      if (!before && put && 'name' in put) name = put.name;
      else if (!before && t[i - 1]?.text === '+' && t[i - 2]?.kind === 'name') name = t[i - 2]!.text;
      else if (before.endsWith('%s') && t[i + 1]?.text === '%') name = t[i + 2]?.text ?? null;
      else if (before.endsWith('{}') && t[i + 2]?.text === 'format') name = t[i + 4]?.text ?? null;
      if (!name) continue;
      const param = fn && file.valuesOf(name, i) === 'param' ? fn.params.indexOf(name) : -1;
      if (param >= 0) return { project: null, projectParam: param, unknown: false };
      const values = file.valuesOf(name, i);
      const found = Array.isArray(values) && values.length === 1 ? file.text(values[0]!) : null;
      const ref = found && SUPABASE_REF.test(found) ? found : null;
      return { project: ref, projectParam: -1, unknown: ref === null };
    }
  }
  return none;
}

const mentions = (file: SourceFile) => file.tokens.some((t) => t.pieces?.some((p) => 'text' in p && p.text.includes(ENDPOINT)));

/** Where a request body puts its `query`. */
function sinks(file: SourceFile): Array<{ span: Span; at: number; line: number }> {
  const t = file.tokens;
  if (!mentions(file)) return [];
  const out: Array<{ span: Span; at: number; line: number }> = [];
  const value = (from: number, at: number) => out.push({ span: { from, to: file.endOf(from) }, at, line: t[at]!.line });
  for (let i = 0; i < t.length; i += 1) {
    if (t[i]!.text !== 'query' || (t[i]!.kind !== 'name' && t[i]!.kind !== 'str')) continue;
    const [prev, next] = [t[i - 1]?.text, t[i + 1]?.text];
    if (next === ':' && (t[i]!.kind === 'str' || file.lang === 'js')) value(i + 2, i);
    else if (next === ']' && t[i + 2]?.text === '=') value(i + 3, i);
    else if (file.lang === 'py' && next === '=' && t[i]!.kind === 'name' && t[i]!.depth > 0 && (prev === '(' || prev === ',')) value(i + 2, i);
    else if (file.lang === 'js' && t[i]!.kind === 'name' && (prev === '{' || prev === ',') && (next === ',' || next === '}')) value(i, i);
  }
  return out;
}

/** Token indices under `if __name__ == '__main__':`, which only a direct run reaches. */
function mainBlock(file: SourceFile): (i: number) => boolean {
  const t = file.tokens;
  const start = t.findIndex((token, i) => token.text === 'if' && token.indent === 0 && t[i + 1]?.text === '__name__');
  if (start < 0) return () => false;
  let end = file.endOf(start, []) + 1;
  while (end < t.length && (t[end]!.kind === 'nl' || t[end]!.indent > 0)) end += 1;
  return (i) => i >= start && i < end;
}

/** Whether the string at `i` is added to, filled in or otherwise changed before it is used. */
function partOfMore(file: SourceFile, i: number, next: number | undefined): boolean {
  const t = file.tokens;
  const before = t[i - 1]?.text;
  const after = next === undefined ? undefined : t[next]?.text;
  if (before === '+' || before === '+=' || after === '+' || after === '%' || after === '.') return true;
  if (before !== '=' || t[i - 2]?.kind !== 'name') return false;
  // Held by a name that is added to, filled in or put inside another text somewhere.
  const name = t[i - 2]!.text;
  if (file.valuesOf(name, i) === null) return true;
  return t.some((token, j) => {
    if (token.pieces && token.pieces.length > 1) return token.pieces.some((p) => 'name' in p && p.name === name);
    if (token.kind !== 'name' || token.text !== name || j === i - 2) return false;
    const [prev, then, method] = [t[j - 1]?.text, t[j + 1]?.text, t[j + 2]?.text];
    return prev === '+' || then === '+' || then === '%' || (then === '.' && method !== 'strip');
  });
}

const STATEMENT = /^(;|const|let|var|export)$/;

/** The name the string at `i` is kept under, alone or inside a list or dict; null when it is used where it stands. */
function keptAs(file: SourceFile, i: number): string | null {
  const t = file.tokens;
  for (let at = i; at > 0; ) {
    const start = t[at - 3];
    if (t[at - 1]!.text === '=' && t[at - 2]?.kind === 'name' && (!start || start.kind === 'nl' || STATEMENT.test(start.text))) return t[at - 2]!.text;
    let open = at - 1;
    for (; open >= 0; open -= 1) {
      const token = t[open]!;
      if (token.kind === 'nl' && token.depth === 0) return null;
      if (token.kind !== 'punct') continue;
      if (token.text === ')' || token.text === ']' || token.text === '}') open = file.pairOf(open);
      else if (token.text === '(' || token.text === '[' || token.text === '{') break;
    }
    // A call's argument is used by the call.
    if (open < 0 || (t[open]!.text === '(' && t[open - 1]?.text !== '=')) return null;
    at = open;
  }
  return null;
}

/** Whether the name a query is kept under is written nowhere else: nothing can send it. */
function neverUsed(files: readonly SourceFile[], name: string): boolean {
  let seen = 0;
  for (const file of files) {
    for (const token of file.tokens) {
      if (token.kind === 'name' && token.text === name) seen += 1;
      else if (token.pieces?.some((p) => ('name' in p ? p.name === name : p.text === name))) seen += 1;
      if (seen > 1) return false;
    }
  }
  return true;
}

/**
 * `runs`: the files the job starts itself. A query sent only from another
 * file's own command line is not the job's.
 */
export function readQueries(files: readonly SourceFile[], runs: ReadonlySet<string>): QueryRead {
  const found: Found[] = [];
  const unread = new Set<string>();
  /** Calls already reported, so the sweep below does not say it again. */
  const reported = new Set<string>();
  const cannotRead = (at: string) => {
    reported.add(at);
    unread.add(`${at} sends a query that is built while it runs`);
  };
  const helpers: QueryHelper[] = [];
  let sends = false;

  for (const file of files) {
    const posts = sinks(file);
    if (!posts.length && mentions(file)) {
      sends = true;
      unread.add(`${posix.basename(file.path)} sends queries in a way that is not read`);
    }
    for (const sink of posts) {
      sends = true;
      const { project, projectParam, unknown } = sinkProject(file, sink.at);
      const param = paramIndex(file, sink.span);
      const text = param ? null : file.text(sink.span);
      if (param) helpers.push({ file, fn: param.fn, param: param.index, project, projectParam, unknown });
      else if (text !== null) found.push({ project, text, at: where(file, sink.line), unknown });
      else cannotRead(where(file, sink.line));
    }
  }

  const mains = new Map(files.filter((f) => f.lang === 'py' && !runs.has(f.path)).map((f) => [f, mainBlock(f)]));
  const argument = (site: CallSite, helper: QueryHelper) => argumentFor(site.call, helper.fn, helper.projectParam);
  followHelpers<QueryHelper>(
    files,
    helpers,
    (site, value, helper) => {
      if (mains.get(site.file)?.(site.call.at)) return;
      const text = value ? site.file.text(value) : null;
      if (text === null) {
        cannotRead(where(site.file, site.call.line));
        return;
      }
      let { project, unknown } = helper;
      if (helper.projectParam >= 0) {
        const arg = argument(site, helper);
        const named = arg ? site.file.text(arg) : null;
        project = named && SUPABASE_REF.test(named) ? named : null;
        // Passed and not told: not the same as leaving the helper its own.
        unknown = arg !== null && project === null;
      }
      found.push({ project, text, at: where(site.file, site.call.line), unknown });
    },
    (site, helper) => {
      if (helper.projectParam < 0) return {};
      const arg = argument(site, helper);
      const outer = arg && paramIndex(site.file, arg);
      if (outer) return { projectParam: outer.index };
      const named = arg ? site.file.text(arg) : null;
      const project = named && SUPABASE_REF.test(named) ? named : null;
      return { project, projectParam: -1, unknown: arg !== null && project === null };
    },
  );

  // Queries kept in constants and lists, which no single call spells out.
  const texts = new Set(found.map((f) => f.text.trim()));
  for (const file of files) {
    const main = mains.get(file);
    const t = file.tokens;
    for (let i = 0; i < t.length; ) {
      const token = t[i]!;
      if (token.kind !== 'str') {
        i += 1;
        continue;
      }
      // A string that is a whole statement is documentation.
      const alone = (i === 0 || t[i - 1]!.kind === 'nl') && t[i + 1]?.kind === 'nl';
      const read = alone || main?.(i) ? null : file.expression(i);
      const written = token.pieces!.map((p) => ('text' in p ? p.text : ' ')).join('');
      // A part of a longer text is no query: listed, it could read more than the code ever asks for.
      const part = partOfMore(file, i, read?.next);
      if (read && !part && looksLikeSql(read.value)) {
        const name = keptAs(file, i);
        if (name && !texts.has(read.value.trim()) && neverUsed(files, name)) unread.add(`${where(file, token.line)} holds a query no code uses, so it is left out`);
        else if (!texts.has(read.value.trim())) found.push({ project: null, text: read.value, at: where(file, token.line) });
        texts.add(read.value.trim());
      } else if ((!read || part) && !alone && !main?.(i) && looksLikeSql(written) && !reported.has(where(file, token.line))) {
        unread.add(`${where(file, token.line)} builds a query while it runs`);
      }
      i = read ? Math.max(read.next, i + 1) : i + 1;
    }
  }

  const projects = [...new Set([...projectsNamed(files), ...found.flatMap((f) => (f.project ? [f.project] : []))])];
  const queries: RunQuery[] = [];
  const seen = new Set<string>();
  let chars = 0;
  for (const f of found) {
    const problem = queryProblem(f.text);
    const project = f.project ?? (projects.length === 1 && !f.unknown ? projects[0]! : null);
    if (problem) unread.add(`The query at ${f.at} is left out: ${problem}`);
    else if (!project) unread.add(`Which project the query at ${f.at} is sent to could not be told`);
    else if (!seen.has(`${project}\n${f.text}`)) {
      seen.add(`${project}\n${f.text}`);
      chars += f.text.length;
      if (queries.length >= RUN_QUERIES_MAX || chars > RUN_QUERIES_CHARS) unread.add(`There are more queries than a run may list: the one at ${f.at} is left out`);
      else queries.push({ project, text: f.text });
    }
  }
  return { queries, projects, notCovered: [...unread], sends: sends || found.length > 0 };
}
