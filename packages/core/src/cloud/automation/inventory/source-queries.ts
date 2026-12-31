/**
 * The database queries source files send, as fixed text, without running them.
 * The cloud sends a run's query only word for word as approved, so a text that
 * cannot be told is reported, never guessed. Only reads are listed.
 */
import { posix } from 'node:path';
import { sha256B64url, utf8 } from '../../encoding.js';
import { RUN_QUERIES_CHARS, RUN_QUERIES_MAX, type RunQuery } from '../run-uses.js';
import { checkQuery, offerable, queryProblem } from './read-only-sql.js';
import { onlyDirect } from './source-facts.js';
import { PLAIN, type Bound, type Frame } from './source-frames.js';
import { waysIn } from './source-helpers.js';
import { linkSources } from './source-link.js';
import { DATABASE_ENDPOINT as ENDPOINT, endpointAt, readsLogSource, spellsDatabase, spellsLogs } from './source-logs.js';
import { asSent, type SourceFile, type Span } from './source-model.js';

export const SUPABASE_REF = /^[a-z0-9]{20}$/;
const PROJECT_URL = /projects\/([a-z0-9]{20})(?=\/|$)/g;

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

/** A query the run cannot send, which the person is to accept. */
export interface Unchecked {
  /** The same while the statement that sends it is, wherever it moves in its file. */
  id: string;
  what: string;
}

/** `about`: what it is read from, when the sentence alone does not say which. */
export const unchecked = (what: string, about = what): Unchecked => ({ id: sha256B64url(utf8(about)), what });

export interface QueryRead {
  queries: RunQuery[];
  /** Supabase projects the sources name. */
  projects: string[];
  notCovered: string[];
  /** Those of `notCovered` that lose a check in the cloud. */
  unchecked: Unchecked[];
  /** Files that send a query this could read, or try to. */
  sends: boolean;
  /** Left out only for the functions they call, which the person may allow. */
  needCalls: Array<{ project: string | null; text: string; calls: string[] }>;
  /** Left out because their project is not in the code. */
  needProject: boolean;
  /** The projects the code itself names; `projects` may also hold the one the person said. */
  named: string[];
  /** A query was listed for the project the person said, its code not naming one. */
  usedTold: boolean;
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

/** As written out; else in an address the reference is put into. */
export function projectsNamed(files: readonly SourceFile[]): string[] {
  const out = new Set<string>();
  const see = (text: string) => {
    for (const m of text.matchAll(PROJECT_URL)) out.add(m[1]!);
  };
  for (const file of files) for (const token of file.tokens) for (const piece of token.pieces ?? []) if ('text' in piece) see(piece.text);
  if (out.size) return [...out];
  for (const file of files) {
    file.tokens.forEach((token, i) => {
      if (token.pieces?.some((p) => 'text' in p && p.text.includes('/projects/'))) see(file.expression(i)?.value ?? '');
    });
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

interface Sink {
  /** Null when the query is added to where it lies, so no one text is what is sent. */
  span: Span | null;
  at: number;
  line: number;
}

const ADDS = new Set(['+=', '||=', '??=']);

/** Where a request body puts its query, under one of `keys`. */
function sinks(file: SourceFile, keys: readonly string[] = ['query']): Sink[] {
  const t = file.tokens;
  const out: Sink[] = [];
  const value = (from: number, at: number) => out.push({ span: { from, to: file.endOf(from) }, at, line: t[at]!.line });
  const added = (at: number) => out.push({ span: null, at, line: t[at]!.line });
  for (let i = 0; i < t.length; i += 1) {
    if (!keys.includes(t[i]!.text) || (t[i]!.kind !== 'name' && t[i]!.kind !== 'str')) continue;
    const [prev, next] = [t[i - 1]?.text, t[i + 1]?.text];
    // `body.query = …` after the body is made.
    const property = prev === '.' && t[i]!.kind === 'name' && !['this', 'self'].includes(t[i - 2]?.text ?? '');
    if (next === ':' && (t[i]!.kind === 'str' || file.lang === 'js')) value(i + 2, i);
    else if (next === ']' && t[i + 2]?.text === '=') value(i + 3, i);
    else if ((next === ']' && ADDS.has(t[i + 2]?.text ?? '')) || (property && ADDS.has(next ?? ''))) added(i);
    else if (property && next === '=') value(i + 2, i);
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
  if (file.valuesOf(name, i) === null || file.isChanged(name, i)) return true;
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

/** The strings a way hands to the names in `span`: sent only as something else when the way is untold. */
function handed(file: SourceFile, span: Span, frame: Frame, out: Set<object>, depth = 0): void {
  if (depth > 6) return;
  for (let i = span.from; i < span.to; i += 1) {
    const token = file.tokens[i]!;
    if (token.kind === 'str') out.add(token);
    if (token.kind !== 'name') continue;
    const bound: Bound | undefined = frame.bound.get(token.text);
    if (bound && 'span' in bound) handed(bound.file, bound.span, bound.frame, out, depth + 1);
    else if (file.isGrown(token.text) || file.isChanged(token.text, i)) {
      // A list that is added to: what is written in it may not be what goes.
      const values = file.valuesOf(token.text, i);
      if (Array.isArray(values)) for (const value of values) handed(file, value, PLAIN, out, depth + 1);
    }
  }
}

/** The whole statement on `line`, to know it again when it moves. */
function statement(file: SourceFile, line: number): string {
  const from = file.tokens.findIndex((t) => t.line === line && t.kind !== 'nl');
  if (from < 0) return '';
  const words = file.tokens.slice(from, file.endOf(from, [';']));
  return words.map((t) => (t.pieces ? t.pieces.map((p) => ('text' in p ? p.text : `{${p.name ?? p.expr ?? ''}}`)).join('') : t.text)).join(' ');
}

/**
 * `runs`: the files the job starts itself. A query sent only from another
 * file's own command line is not the job's.
 */
export function readQueries(files: readonly SourceFile[], runs: ReadonlySet<string>, allowed: QueryAllowed = {}): QueryRead {
  const found: Found[] = [];
  /** Said, and lost to the run. */
  const lost = new Map<string, Unchecked>();
  /** Said only: nothing the job does is lost. */
  const noted = new Set<string>();
  const lose = (what: string, file?: SourceFile, line?: number) => {
    const about = file && line !== undefined ? `${posix.basename(file.path)}\n${statement(file, line)}` : what;
    lost.set(what, unchecked(what, about));
  };
  /** Calls that send, each read at its own: a build that no call sends is reported only without one. */
  let posted = 0;
  /** Calls already reported, so the sweep below does not say it again. */
  const reported = new Set<string>();
  const cannotRead = (file: SourceFile, line: number) => {
    const at = where(file, line);
    reported.add(at);
    lose(`${at} sends a query that is built while it runs`, file, line);
  };
  let sends = false;
  linkSources(files);
  const never = onlyDirect(runs);
  const ways = waysIn(files, never);
  const logs = files.some(spellsLogs);
  /** Texts sent to the logs, and strings handed to a send that makes them something else. */
  const logTexts = new Set<string>();
  const altered = new Set<object>();

  for (const file of files) {
    const all = spellsDatabase(file) ? sinks(file) : [];
    if (logs) {
      for (const sink of sinks(file, ['query', 'sql'])) {
        if (!sink.span || endpointAt(file, sink.at) !== 'logs') continue;
        for (const frame of ways(file, sink.at)?.frames ?? []) {
          const text = file.text(sink.span, frame);
          if (text !== null) logTexts.add(text.trim());
          handed(file, sink.span, frame, altered);
        }
      }
    }
    if (!all.length && spellsDatabase(file)) {
      sends = true;
      lose(`${posix.basename(file.path)} sends queries in a way that is not read`);
    }
    for (const sink of all) {
      const endpoint = logs ? endpointAt(file, sink.at) : 'database';
      if (endpoint === 'logs') continue;
      sends = true;
      posted += 1;
      if (never(file, sink.at)) continue;
      const reached = sink.span && ways(file, sink.at);
      if (!sink.span || !reached) {
        cannotRead(file, sink.line);
        continue;
      }
      const span = sink.span;
      // A helper nothing calls only hands on what it would be given.
      const fn = file.functionAt(sink.at);
      const handsOn = span.to === span.from + 1 && Boolean(fn?.params.includes(file.tokens[span.from]!.text));
      for (const frame of reached.frames) {
        const text = asSent(() => file.text(span, frame));
        const site = frame.site && files.find((f) => f.path === frame.site!.file);
        const [at, line] = site ? [site, frame.site!.line] : [file, sink.line];
        if (text !== null) {
          if (endpoint === 'either' && readsLogSource(text) && logs) logTexts.add(text.trim());
          else found.push({ ...sinkProject(file, sink.at, frame), text, at: where(at, line) });
        } else if (!reached.dead || !handsOn) {
          cannotRead(at, line);
          handed(file, span, frame, altered);
        }
      }
    }
  }

  // Queries kept in constants and lists, which no single call spells out.
  const texts = new Set([...found.map((f) => f.text.trim()), ...logTexts]);
  // A job that reads only logs has no database query to find.
  for (const file of logs && !files.some(spellsDatabase) ? [] : files) {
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
      const read = alone || main?.(i) ? null : asSent(() => file.expression(i, t.length, PLAIN));
      const written = token.pieces!.map((p) => ('text' in p ? p.text : ' ')).join('');
      const skip = altered.has(token) || (logs && readsLogSource(read?.value ?? written));
      // A part of a longer text is no query: listed, it could read more than the code ever asks for.
      const part = partOfMore(file, i, read?.next);
      // A text with places to fill is not one that is sent as it is.
      if (!skip && read && !part && !/\{\w*\}|%s(?![A-Za-z0-9_])|%\(\w+\)s/.test(read.value) && looksLikeSql(read.value)) {
        const name = keptAs(file, i);
        if (name && !texts.has(read.value.trim()) && neverUsed(files, name)) noted.add(`${where(file, token.line)} holds a query no code uses, so it is left out`);
        else if (!texts.has(read.value.trim())) found.push({ project: null, text: read.value, at: where(file, token.line) });
        texts.add(read.value.trim());
      } else if (!skip && !posted && (!read || part) && !alone && !main?.(i) && looksLikeSql(written) && !reported.has(where(file, token.line))) {
        lose(`${where(file, token.line)} builds a query while it runs`, file, token.line);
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
      const what = `The query at ${f.at} is left out: ${problem}`;
      lost.set(what, unchecked(what, f.text));
    } else if (!project) {
      needProject = true;
      const what = `Which project the query at ${f.at} is sent to could not be told`;
      lost.set(what, unchecked(what, `project\n${f.text}`));
    }
    else if (!seen.has(`${project}\n${f.text}`)) {
      seen.add(`${project}\n${f.text}`);
      chars += f.text.length;
      if (queries.length >= RUN_QUERIES_MAX || chars > RUN_QUERIES_CHARS) lose(`There are more queries than a run may list: the one at ${f.at} is left out`);
      else queries.push({ project, text: f.text });
    }
  }
  const all = usedTold && told && !projects.includes(told) ? [...projects, told] : projects;
  return { queries, projects: all, notCovered: [...lost.keys(), ...noted], unchecked: [...lost.values()], sends: sends || found.length > 0, needCalls, needProject, named: projects, usedTold };
}
