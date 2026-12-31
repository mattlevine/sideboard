/**
 * Which files an automation's job names: from its prompt, from what past runs
 * did, and from following the code those start and import. A candidate here is
 * only that; file-gate.ts decides what may be listed.
 *
 * Folders beside the job's own can hold private material. So a file outside the
 * job's own folder is taken only when the job uses it: a past run did, or its
 * code opens, loads or starts it. What is merely named there is reported.
 */
import { posix } from 'node:path';
import { SOURCE_BYTES_MAX } from '../grant.js';
import { namedFileStamp, namedPathProblem, readNamedFile, stateNameProblem } from '../named-files.js';
import { secretPathProblem } from '../secret-paths.js';
import { isFileThere, type Candidate } from './file-gate.js';
import type { PastCommand, PastRuns } from './past-runs.js';
import { promptNames } from './prompt-names.js';
import { shellCommands, type ShellRead } from './shell-words.js';
import { languageOf } from './source-lex.js';
import { readSources, type PathRef, type SourceFacts, type Spawn } from './source-facts.js';
import { SourceFile, type Where } from './source-model.js';

const FOLLOW_MAX = 60;
const INTERPRETERS = /^(python[\d.]*|node|bash|sh|zsh|tsx|ts-node|deno|bun|ruby|perl|source|\.)$/;
/** Programs that start another, named later in the line. */
const LAUNCHERS = /^(uv|uvx|poetry|pipenv|pdm|rye|npx|pnpm|npm|yarn|bunx|direnv|doppler|op|caffeinate|flock|stdbuf|setsid|xargs)$/;
/** Larger code is not read: it is not a job's own script. */
const CODE_BYTES_MAX = 512 * 1024;
const SHELL = /\.(sh|bash|zsh)$/i;
const CODE = /\.(py|pyw|[cm]?[jt]sx?|sh|bash|zsh|rb|pl)$/i;

export interface Found extends Candidate {
  /** Named to be run, or opened or loaded by followed code, so a proposal cannot leave it out. */
  coded: boolean;
}

export interface Followed {
  /** Where the job runs; null when it could not be told, or is the home folder. */
  folder: string | null;
  /** The job's own folder, where its main script is: what is named there is its own. */
  jobDirs: string[];
  cwd: string;
  candidates: Map<string, Found>;
  /** The Python and JavaScript files followed. */
  sources: SourceFile[];
  facts: SourceFacts;
  shell: Pick<ShellRead, 'commands' | 'partial'> & { env: string[] };
  /** Files the job starts itself. */
  runs: Set<string>;
  /** The files whose text was read as code or shell: what `sources`, `facts` and `shell` come from. */
  read: string[];
  /** Path → what was seen there, to tell when it changes. */
  stamps: Record<string, string | null>;
  notes: string[];
  /** Why it cannot be switched on: something it starts could not be told. */
  blockers: string[];
  /** Everything read, for checking a name a proposal adds. */
  seenText: string;
}

export interface FollowInput {
  prompt: string;
  past: PastRuns;
  projectPath: string | null;
  home: string;
  privateDirs: readonly string[];
  /** What an approval was worked out from, read again even where no past run names it now. */
  keep?: Pick<Followed, 'cwd' | 'read'> & { runs: readonly string[] };
}

export const under = (folder: string, path: string): boolean => path.startsWith(`${folder}/`);

/** The script a command starts, at its full path; null when it starts a program from the path. */
export function scriptOf(command: Pick<PastCommand, 'argv' | 'cwd'>, home: string): string | null {
  const [program, ...args] = command.argv;
  if (!program) return null;
  const full = (w: string) => posix.resolve(command.cwd, w === '~' || w.startsWith('~/') ? posix.join(home, w.slice(1)) : w);
  if (LAUNCHERS.test(posix.basename(program))) {
    const script = args.find((a) => !a.startsWith('-') && CODE.test(a));
    return script ? full(script) : null;
  }
  if (INTERPRETERS.test(posix.basename(program))) {
    const module = args.indexOf('-m');
    if (module >= 0 && args[module + 1]) return full(`${args[module + 1]!.replace(/\./g, '/')}.py`);
    if (args.some((a) => a === '-c' || a === '-e')) return null;
    const script = args.find((a) => !a.startsWith('-') && a !== 'run');
    return script ? full(script) : null;
  }
  return program.includes('/') ? full(program) : null;
}

/** The most common of these, the first on a tie. */
function commonest(values: string[]): string | null {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

export function followFiles(input: FollowInput): Followed {
  const { home, past, projectPath } = input;
  const privateDir = (path: string) => input.privateDirs.some((d) => path === d || under(d, path));
  const chatCwd = past.cwds[0] ?? null;
  const usableFolder = (dir: string) => under(home, dir) && !privateDir(dir) && !namedPathProblem(`${dir}/x`, home);
  const atHome = (w: string) => (w.startsWith('~/') ? posix.join(home, w.slice(2)) : w);

  // The job folder: where its program is, or where it changes to before running.
  const starts = past.firstCommands.filter((c) => c.turn < past.runTurns);
  const prompted = promptNames(input.prompt);
  const promptShell = prompted.lines.map((line) => shellCommands(line, { home, cwd: chatCwd ?? projectPath ?? home }));
  const promptCommands = promptShell.flatMap((s) => s.commands).map((c) => ({ ...c, turn: 0 }));
  const folders = (starts.length ? starts : promptCommands).flatMap((c) => {
    if (chatCwd && c.cwd !== chatCwd) return [c.cwd];
    const script = scriptOf(c, home);
    return script && isFileThere(script) ? [posix.dirname(script)] : [];
  });
  const named = prompted.words.filter((w) => !w.negated).map((w) => atHome(w.word)).filter((w) => w.startsWith('/') && CODE.test(w) && isFileThere(w));
  const chosen = commonest(folders.filter(usableFolder)) ?? commonest(named.map((p) => posix.dirname(p)).filter(usableFolder));
  const folder = projectPath ? null : chosen;
  const cwd = input.keep?.cwd ?? projectPath ?? folder ?? (chatCwd && under(home, chatCwd) ? chatCwd : home);
  const where: Where = { home, cwd };

  // The job's own folder: where the script its runs start first is. Not one a later step is in.
  const mains: string[] = [];
  for (let turn = 0; turn < past.runTurns; turn += 1) {
    const first = past.commands.filter((c) => c.turn === turn).map((c) => scriptOf(c, home)).find((s) => s !== null && isFileThere(s));
    if (first) mains.push(posix.dirname(first));
  }
  const fromPromptScripts = [...promptCommands.map((c) => scriptOf(c, home)), ...prompted.words.filter((w) => w.run && CODE.test(w.word)).map((w) => posix.resolve(cwd, atHome(w.word)))]
    .filter((p): p is string => p !== null && isFileThere(p))
    .map((p) => posix.dirname(p));
  const ownDir = commonest(mains.filter(usableFolder)) ?? commonest(fromPromptScripts.filter(usableFolder));
  const jobDirs = ownDir ? [ownDir] : [];
  const own = (path: string) => jobDirs.some((dir) => under(dir, path)) || (projectPath !== null && under(projectPath, path));

  const candidates = new Map<string, Found>();
  const stamps: Record<string, string | null> = {};
  const notes = new Set<string>();
  const blockers = new Set<string>();
  /** Why a named file was not taken; said only when nothing else took it. */
  const skipped = new Map<string, string>();
  /** Files the prompt says to leave alone. */
  const banned = new Set(prompted.words.filter((w) => w.negated).map((w) => posix.resolve(cwd, atHome(w.word))));
  const see = (path: string) => {
    if (under(home, path)) stamps[path] = namedFileStamp(path);
  };
  const add = (path: string, flags: Partial<Found>, why: string) => {
    see(path);
    const had = candidates.get(path) ?? { path, read: false, write: false, instructions: false, needed: false, coded: false, why: [] };
    for (const key of ['read', 'write', 'needed', 'coded', 'instructions'] as const) had[key] ||= flags[key] === true;
    if (!had.why.includes(why)) had.why.push(why);
    candidates.set(path, had);
  };
  /** The text of a file the inventory may open. A file of keys never is. */
  const textOf = (path: string): string | null => {
    if (!under(home, path) || namedPathProblem(path, home) || secretPathProblem(path, home)) return null;
    try {
      const { bytes } = readNamedFile(path, { home, role: 'source', maxBytes: SOURCE_BYTES_MAX, privateDirs: input.privateDirs });
      return bytes.includes(0) ? null : bytes.toString('utf8');
    } catch {
      return null;
    }
  };

  const runs = new Set<string>(input.keep?.runs);
  const queue: string[] = [];
  const follow = (path: string) => {
    if (isFileThere(path) && !queue.includes(path)) queue.push(path);
  };
  // First, so the limit on files never cuts one of them.
  for (const path of input.keep?.read ?? []) follow(path);
  /** A script the job starts: it is needed, read and run. */
  const start = (script: string, why: string) => {
    if (!under(home, script)) return;
    add(script, { read: true, coded: true, needed: true }, why);
    runs.add(script);
    follow(script);
  };

  // What the job starts: needed when most runs started it, or the prompt says to.
  const started = new Map<string, Set<number>>();
  for (const command of past.commands) {
    const script = scriptOf(command, home);
    if (script) started.set(script, (started.get(script) ?? new Set()).add(command.turn));
  }
  for (const [script, turns] of started) {
    if (!under(home, script) || !isFileThere(script)) continue;
    const inRuns = [...turns].filter((t) => t < past.runTurns).length;
    const needed = inRuns > 0 && inRuns * 2 >= past.runTurns;
    if (needed) runs.add(script);
    add(script, { read: true, needed }, inRuns ? `Run in ${inRuns} of ${past.runTurns} past runs` : 'Run while answering a past run');
    // What a reply ran is not the job: its contents name nothing for it.
    if (inRuns) follow(script);
  }

  for (const shell of promptShell) {
    for (const c of shell.commands) {
      const script = scriptOf(c, home);
      const at = script && posix.resolve(cwd, posix.relative(c.cwd, script));
      if (at && isFileThere(at)) start(at, 'Run by a command in the prompt');
    }
    for (const path of shell.writes) if (isFileThere(path)) add(path, { write: true, coded: true }, 'Written by a command in the prompt');
  }
  for (const word of prompted.words) {
    const full = posix.resolve(cwd, atHome(word.word));
    if (word.negated || !isFileThere(full) || !under(home, full)) continue;
    if (word.run && CODE.test(word.word)) start(full, 'The prompt says to run it');
    else add(full, { read: true }, 'Named in the prompt');
  }

  const total = past.runs;
  for (const [path, count] of past.reads) {
    if (!under(home, path) || !isFileThere(path) || banned.has(path)) continue;
    add(path, { read: true }, `Read in ${count} of ${total} past runs`);
  }
  for (const path of past.writes) {
    // Code edited once in a chat is not something the job writes.
    if (!under(home, path) || !isFileThere(path) || stateNameProblem(path) || banned.has(path)) continue;
    add(path, { write: true }, 'Written in a past run');
  }

  const sources: SourceFile[] = [];
  const shell: Followed['shell'] = { commands: [], partial: false, env: [] };
  for (const command of past.commands) {
    const name = posix.basename(command.argv[0]!);
    if (command.turn < past.runTurns && LAUNCHERS.test(name) && !scriptOf(command, home)) notes.add(`What ${name} starts could not be followed: what it uses may be missing`);
  }
  if (past.partial) notes.add('Part of some past commands could not be read: what they touch may be missing');
  const texts: string[] = [input.prompt];
  const loaded = new Set<string>();
  const read: string[] = [];
  let facts: SourceFacts = { paths: [], spawns: [], env: [], hosts: [], programs: [], unread: [] };
  const names = (path: string) => posix.basename(path);

  const collect = (ref: PathRef) => {
    const path = ref.candidates.find(isFileThere) ?? ref.candidates[0]!;
    const there = isFileThere(path);
    if (ref.import) {
      // A module that is not on disk is the language's own or an installed one.
      if (!there || !under(home, path)) return;
      add(path, { read: true, coded: true, needed: true }, `Loaded by ${names(ref.from)}`);
      follow(path);
      return;
    }
    if (!there && !ref.opened) return;
    if (!there) see(path);
    if (!under(home, path)) {
      if (there && ref.opened) notes.add(`${path} is outside your home folder, so it does not follow`);
      return;
    }
    // Outside the job folder, a file is taken only when the job's own code opens it.
    const mine = own(ref.from) || runs.has(ref.from);
    if (ref.from !== path && !(mine && (ref.opened || own(path)))) {
      if (there) skipped.set(path, `${path} is named by ${names(ref.from)}${mine ? ' but not opened there' : ', which is outside the job folder'}, so it was not added`);
      return;
    }
    if (banned.has(path) && !ref.opened) return;
    if (banned.has(path)) notes.add(`The prompt says to leave ${path} alone, but ${names(ref.from)} opens it`);
    add(path, { read: !ref.write, write: ref.write, coded: ref.opened }, `${ref.write ? 'Written' : ref.opened ? 'Opened' : 'Named'} by ${names(ref.from)}`);
    if (!ref.write && ref.opened && SHELL.test(path)) follow(path);
  };

  /** A command the code or a shell script starts: the scripts it runs, and the files it names. */
  const command = (line: string, at: string, from: string, script: string | undefined): void => {
    const read = shellCommands(line, { home, cwd: at }, script);
    shell.commands.push(...read.commands);
    shell.env.push(...read.env);
    shell.partial ||= read.partial;
    for (const file of read.reads) collect({ candidates: [file], from, line: 0, write: false, import: false, opened: true });
    for (const file of read.writes) collect({ candidates: [file], from, line: 0, write: true, import: false, opened: true });
    for (const c of read.commands) {
      const found = scriptOf(c, home);
      if (!found) continue;
      // Where it is started, else beside the file that starts it.
      const there = [found, posix.resolve(posix.dirname(from), posix.relative(c.cwd, found))].find(isFileThere);
      if (there) start(there, `Run by ${names(from)}`);
      else if (CODE.test(found) && under(home, found)) add(found, { read: true, coded: true, needed: true }, `Run by ${names(from)}`);
    }
    for (const blind of read.blind) blockers.add(`${names(from)} starts a script whose name could not be told (${blind}), so what it needs may be missing`);
    // A script of our own reading is told in full; a command of the code's is not.
    if (read.partial && !read.blind.length) notes.add(`Part of ${names(from)} could not be read: what it touches may be missing`);
  };
  const spawned = new Set<string>();
  const spawn = (s: Spawn) => {
    const key = `${s.from}\n${s.cwd}\n${s.command}`;
    if (spawned.has(key)) return;
    spawned.add(key);
    if (s.cwd === null) notes.add(`${names(s.from)} starts a program in a folder that could not be told`);
    command(s.command, s.cwd ?? cwd, s.from, undefined);
  };

  for (let round = 0; round < 8; round += 1) {
    const next = queue.filter((p) => !loaded.has(p)).slice(0, FOLLOW_MAX - loaded.size);
    if (!next.length) break;
    for (const path of next) {
      loaded.add(path);
      see(path);
      const text = textOf(path);
      if (text === null) continue;
      if (text.length > CODE_BYTES_MAX) {
        notes.add(`${path} is too large to read as code, so what it uses may be missing`);
        continue;
      }
      texts.push(text);
      read.push(path);
      const lang = languageOf(path);
      const isShell = !lang && (SHELL.test(path) || /^#!.*\b(ba|z|da)?sh\b/.test(text));
      if (lang) sources.push(new SourceFile(path, text, lang, where));
      else if (!isShell && /^#!.*\bpython/.test(text)) sources.push(new SourceFile(path, text, 'py', where));
      else if (!isShell) notes.add(`${path} is code of a kind that is not read, so what it uses may be missing`);
      if (isShell) command(text, cwd, path, path);
    }
    facts = readSources(sources, runs);
    for (const ref of facts.paths) collect(ref);
    for (const s of facts.spawns) spawn(s);
  }
  if (queue.length > loaded.size) notes.add(`Only the first ${FOLLOW_MAX} files of code were read`);
  for (const unread of facts.unread) notes.add(`${unread}: what it touches may be missing`);
  for (const [path, note] of skipped) if (!candidates.has(path)) notes.add(note);
  for (const path of banned) if (isFileThere(path) && !candidates.has(path)) notes.add(`The prompt says to leave ${path} alone, so it was not added`);

  return { folder, jobDirs, cwd, candidates, sources, facts, shell, runs, read, stamps, notes: [...notes], blockers: [...blockers], seenText: texts.join('\n') };
}
