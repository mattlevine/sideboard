/**
 * The database queries source files send, as fixed text, without running them.
 * The cloud sends a run's query only word for word as approved, so a text that
 * cannot be told is reported, never guessed. Only reads are listed.
 */
import { posix } from 'node:path';
import { RUN_QUERIES_CHARS, RUN_QUERIES_MAX, type RunQuery } from '../run-uses.js';
import { checkQuery, offerable, queryProblem } from './read-only-sql.js';
import { onlyDirect } from './source-facts.js';
import { PLAIN, type Frame } from './source-frames.js';
import { waysIn } from './source-helpers.js';
import { linkSources } from './source-link.js';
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

export interface QueryRead {
  queries: RunQuery[];
  /** Supabase projects the sources name. */
  projects: string[];
  notCovered: string[];
  /** Files that send a query this could read, or try to. */
  sends: boolean;
  /** Left out only for the functions they call, which the person may allow. */
  needCalls: Array<{ project: string | null; text: string; calls: string[] }>;
  /** Left out because their project is not in the code. */
  needProject: boolean;
}

/** What the person has said that the code does not. */
export interface QueryAllowed {
  functions?: readonly string[];
  /** The project this job uses, when the code names none. */
  project?: string;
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

const REF_IN = /(?:^|\/projects\/)([a-z0-9]{20})(?:\/database\/query|\/)?$/;

/** The project a sink at token `at` sends to, this way: in its function, else in its file. */
function sinkProject(file: SourceFile, at: number, frame: Frame): { project: string | null; unknown: boolean } {
  const fn = file.functionAt(at);
  const t = file.tokens;
  const inFn = fn ? t.map((_, i) => i).slice(fn.from, fn.to) : [];
  for (const range of [inFn, t.map((_, i) => i)]) {
    for (const i of range) {
      const pieces = t[i]!.pieces;
      const n = pieces?.findIndex((p) => 'text' in p && p.text.includes(ENDPOINT)) ?? -1;
      if (!pieces || n < 0) continue;
      const text = (pieces[n] as { text: string }).text;
      const literal = /projects\/([a-z0-9]{20})\/database\/query/.exec(text);
      if (literal) return { project: literal[1]!, unknown: false };
      const before = text.slice(0, text.indexOf(ENDPOINT));
      const put = pieces[n - 1];
      let value: string | null;
      if (!before && put && 'name' in put) value = put.name !== null ? file.lookup(put.name, i, frame) : null;
      else if (!before && t[i - 1]?.text === '+' && t[i - 2]?.kind === 'name') value = file.lookup(t[i - 2]!.text, i, frame);
      else if (before.endsWith('%s') && t[i + 1]?.text === '%') value = t[i + 2]?.kind === 'name' ? file.lookup(t[i + 2]!.text, i, frame) : null;
      else if (before.endsWith('{}') && t[i + 2]?.text === 'format') value = t[i + 4]?.kind === 'name' ? file.lookup(t[i + 4]!.text, i, frame) : null;
      else continue;
      const ref = value === null ? null : (REF_IN.exec(value)?.[1] ?? null);
      return { project: ref, unknown: ref === null };
    }
  }
  return { project: null, unknown: false };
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
export function readQueries(files: readonly SourceFile[], runs: ReadonlySet<string>, allowed: QueryAllowed = {}): QueryRead {
  const found: Found[] = [];
  const unread = new Set<string>();
  /** Calls that send, each read at its own: a build that no call sends is reported only without one. */
  let posted = 0;
  /** Calls already reported, so the sweep below does not say it again. */
  const reported = new Set<string>();
  const cannotRead = (at: string) => {
    reported.add(at);
    unread.add(`${at} sends a query that is built while it runs`);
  };
  let sends = false;
  linkSources(files);
  const never = onlyDirect(runs);
  const ways = waysIn(files, never);

  for (const file of files) {
    const posts = sinks(file);
    if (!posts.length && mentions(file)) {
      sends = true;
      unread.add(`${posix.basename(file.path)} sends queries in a way that is not read`);
    }
    for (const sink of posts) {
      sends = true;
      posted += 1;
      if (never(file, sink.at)) continue;
      const reached = ways(file, sink.at);
      if (!reached) {
        cannotRead(where(file, sink.line));
        continue;
      }
      // A helper nothing calls only hands on what it would be given.
      const fn = file.functionAt(sink.at);
      const handsOn = sink.span.to === sink.span.from + 1 && Boolean(fn?.params.includes(file.tokens[sink.span.from]!.text));
      for (const frame of reached.frames) {
        const text = file.text(sink.span, frame);
        const at = frame.site ? `${posix.basename(frame.site.file)} line ${frame.site.line}` : where(file, sink.line);
        if (text !== null) found.push({ ...sinkProject(file, sink.at, frame), text, at });
        else if (!reached.dead || !handsOn) cannotRead(at);
      }
    }
  }

  // Queries kept in constants and lists, which no single call spells out.
  const texts = new Set(found.map((f) => f.text.trim()));
  for (const file of files) {
    const main = file.lang === 'py' && !runs.has(file.path) ? (i: number) => file.inMain(i) : null;
    const t = file.tokens;
    for (let i = 0; i < t.length; ) {
      const token = t[i]!;
      if (token.kind !== 'str') {
        i += 1;
        continue;
      }
      // A string that is a whole statement is documentation.
      const alone = (i === 0 || t[i - 1]!.kind === 'nl') && t[i + 1]?.kind === 'nl';
      const read = alone || main?.(i) ? null : file.expression(i, t.length, PLAIN);
      const written = token.pieces!.map((p) => ('text' in p ? p.text : ' ')).join('');
      // A part of a longer text is no query: listed, it could read more than the code ever asks for.
      const part = partOfMore(file, i, read?.next);
      // A text with places to fill is not one that is sent as it is.
      if (read && !part && !/\{\w*\}|%s(?![A-Za-z0-9_])|%\(\w+\)s/.test(read.value) && looksLikeSql(read.value)) {
        const name = keptAs(file, i);
        if (name && !texts.has(read.value.trim()) && neverUsed(files, name)) unread.add(`${where(file, token.line)} holds a query no code uses, so it is left out`);
        else if (!texts.has(read.value.trim())) found.push({ project: null, text: read.value, at: where(file, token.line) });
        texts.add(read.value.trim());
      } else if (!posted && (!read || part) && !alone && !main?.(i) && looksLikeSql(written) && !reported.has(where(file, token.line))) {
        unread.add(`${where(file, token.line)} builds a query while it runs`);
      }
      i = read ? Math.max(read.next, i + 1) : i + 1;
    }
  }

  const projects = [...new Set([...projectsNamed(files), ...found.flatMap((f) => (f.project ? [f.project] : []))])];
  const queries: RunQuery[] = [];
  const seen = new Set<string>();
  let chars = 0;
  const needCalls: QueryRead['needCalls'] = [];
  let needProject = false;
  const functions = new Set(allowed.functions ?? []);
  // Where the code does not say which project, only the person can.
  const told = allowed.project && SUPABASE_REF.test(allowed.project) ? allowed.project : null;
  let usedTold = false;
  for (const f of found) {
    const problem = queryProblem(f.text, functions);
    const only = projects.length === 1 && !f.unknown ? projects[0]! : null;
    const project = f.project ?? only ?? told;
    if (!f.project && !only && told) usedTold = true;
    if (problem) {
      const check = checkQuery(f.text);
      if (!check.problem && check.calls.every(offerable) && !needCalls.some((n) => n.text === f.text)) needCalls.push({ project, text: f.text, calls: check.calls });
      unread.add(`The query at ${f.at} is left out: ${problem}`);
    } else if (!project) {
      needProject = true;
      unread.add(`Which project the query at ${f.at} is sent to could not be told`);
    }
    else if (!seen.has(`${project}\n${f.text}`)) {
      seen.add(`${project}\n${f.text}`);
      chars += f.text.length;
      if (queries.length >= RUN_QUERIES_MAX || chars > RUN_QUERIES_CHARS) unread.add(`There are more queries than a run may list: the one at ${f.at} is left out`);
      else queries.push({ project, text: f.text });
    }
  }
  const all = usedTold && told && !projects.includes(told) ? [...projects, told] : projects;
  return { queries, projects: all, notCovered: [...unread], sends: sends || found.length > 0, needCalls, needProject };
}
