/**
 * The database queries source files send, as fixed text, without running them.
 * The cloud sends a run's query only word for word as approved, so a text that
 * cannot be told is reported, never guessed. Only reads are listed.
 */
import { posix } from 'node:path';
import { RUN_QUERIES_CHARS, RUN_QUERIES_MAX, RUN_QUERY_CHARS, type RunQuery } from '../run-uses.js';
import { argumentFor, followHelpers, paramIndex, type CallSite, type Helper } from './source-helpers.js';
import type { SourceFile, Span } from './source-model.js';

export const SUPABASE_REF = /^[a-z0-9]{20}$/;
const PROJECT_URL = /projects\/([a-z0-9]{20})(?=\/|$)/g;
const ENDPOINT = '/database/query';
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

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

/** Words a read has no use for, and calls that change something or reach out. */
const WRITES = /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|merge|call|do|copy|lock|vacuum|into)\b/i;
const ACTS = /\b(pg_terminate_backend|pg_cancel_backend|pg_reload_conf|set_config|nextval|setval|lo_export|lo_import|pg_read_file|pg_read_binary_file|dblink\w*|http\w*)\s*\(|\b(net|cron|http|extensions\s*\.\s*http\w*)\s*\./i;

/** Why a run nobody watches may not have this query listed; null when it only reads. */
export function queryProblem(sql: string): string | null {
  if (sql.length > RUN_QUERY_CHARS) return 'it is too long';
  if (HIDDEN.test(sql)) return 'it has hidden characters';
  // Comments and quoted values say nothing of what it does; a quoted name does.
  const code = sql
    .replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, ' ? ')
    .replace(/"([^"]*)"/g, '$1');
  if (!/^\s*(\?\s*)*\(*\s*(select|with)\b/i.test(code)) return 'it does not only read';
  if (code.includes('$$') || /;\s*[^\s?]/.test(code)) return 'it is more than one statement';
  if (WRITES.test(code) || ACTS.test(code)) return 'it can change something or reach out';
  return null;
}

interface QueryHelper extends Helper {
  project: string | null;
  projectParam: number;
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
function sinkProject(file: SourceFile, at: number): { project: string | null; projectParam: number } {
  const fn = file.functionAt(at);
  const none = { project: null, projectParam: -1 };
  const t = file.tokens;
  const inFn = fn ? t.map((_, i) => i).slice(fn.from, fn.to) : [];
  for (const range of [inFn, t.map((_, i) => i)]) {
    for (const i of range) {
      const pieces = t[i]!.pieces;
      const n = pieces?.findIndex((p) => 'text' in p && p.text.includes(ENDPOINT)) ?? -1;
      if (!pieces || n < 0) continue;
      const text = (pieces[n] as { text: string }).text;
      const literal = /projects\/([a-z0-9]{20})\/database\/query/.exec(text);
      if (literal) return { project: literal[1]!, projectParam: -1 };
      const before = text.slice(0, text.indexOf(ENDPOINT));
      const put = pieces[n - 1];
      let name: string | null = null;
      if (!before && put && 'name' in put) name = put.name;
      else if (!before && t[i - 1]?.text === '+' && t[i - 2]?.kind === 'name') name = t[i - 2]!.text;
      else if (before.endsWith('%s') && t[i + 1]?.text === '%') name = t[i + 2]?.text ?? null;
      else if (before.endsWith('{}') && t[i + 2]?.text === 'format') name = t[i + 4]?.text ?? null;
      if (!name) continue;
      const param = fn && file.valuesOf(name, i) === 'param' ? fn.params.indexOf(name) : -1;
      if (param >= 0) return { project: null, projectParam: param };
      const values = file.valuesOf(name, i);
      const found = Array.isArray(values) && values.length === 1 ? file.text(values[0]!) : null;
      return { project: found && SUPABASE_REF.test(found) ? found : null, projectParam: -1 };
    }
  }
  return none;
}

/** Where a request body puts its `query`. */
function sinks(file: SourceFile): Array<{ span: Span; at: number; line: number }> {
  const t = file.tokens;
  if (!t.some((token) => token.pieces?.some((p) => 'text' in p && p.text.includes(ENDPOINT)))) return [];
  const out: Array<{ span: Span; at: number; line: number }> = [];
  const value = (from: number, at: number) => out.push({ span: { from, to: file.endOf(from) }, at, line: t[at]!.line });
  for (let i = 0; i < t.length; i += 1) {
    if (t[i]!.text !== 'query' || (t[i]!.kind !== 'name' && t[i]!.kind !== 'str')) continue;
    const [prev, next] = [t[i - 1]?.text, t[i + 1]?.text];
    if (next === ':' && (t[i]!.kind === 'str' || file.lang === 'js')) value(i + 2, i);
    else if (next === ']' && t[i + 2]?.text === '=') value(i + 3, i);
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
    for (const sink of sinks(file)) {
      sends = true;
      const { project, projectParam } = sinkProject(file, sink.at);
      const param = paramIndex(file, sink.span);
      const text = param ? null : file.text(sink.span);
      if (param) helpers.push({ file, fn: param.fn, param: param.index, project, projectParam });
      else if (text !== null) found.push({ project, text, at: where(file, sink.line) });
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
      let project = helper.project;
      if (helper.projectParam >= 0) {
        const arg = argument(site, helper);
        const named = arg ? site.file.text(arg) : null;
        project = named && SUPABASE_REF.test(named) ? named : null;
      }
      found.push({ project, text, at: where(site.file, site.call.line) });
    },
    (site, helper) => {
      if (helper.projectParam < 0) return {};
      const arg = argument(site, helper);
      const outer = arg && paramIndex(site.file, arg);
      if (outer) return { projectParam: outer.index };
      const named = arg ? site.file.text(arg) : null;
      return { project: named && SUPABASE_REF.test(named) ? named : null, projectParam: -1 };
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
        if (!texts.has(read.value.trim())) found.push({ project: null, text: read.value, at: where(file, token.line) });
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
    const project = f.project ?? (projects.length === 1 ? projects[0]! : null);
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
