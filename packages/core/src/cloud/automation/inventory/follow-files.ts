/**
 * Which files an automation's job names: from its prompt, from what past runs
 * did, and from following the code those start and import. A candidate here is
 * only that; file-gate.ts decides what may be listed.
 *
 * Folders beside the job's own can hold private material. So a file outside the
 * job folder is followed only to the code it loads: what else it names is
 * reported, not collected.
 */
import { posix } from 'node:path';
import { SOURCE_BYTES_MAX } from '../grant.js';
import { namedFileStamp, namedPathProblem, readNamedFile, stateNameProblem } from '../named-files.js';
import { secretPathProblem } from '../secret-paths.js';
import { isFileThere, type Candidate } from './file-gate.js';
import type { PastCommand, PastRuns } from './past-runs.js';
import { shellCommands, type ShellRead } from './shell-words.js';
import { languageOf } from './source-lex.js';
import { readSources, type PathRef, type SourceFacts } from './source-facts.js';
import { SourceFile, type Where } from './source-model.js';

const FOLLOW_MAX = 60;
const INTERPRETERS = /^(python[\d.]*|node|bash|sh|zsh|tsx|ts-node|deno|bun|ruby|perl)$/;
/** Programs that start another, named later in the line. */
const LAUNCHERS = /^(uv|uvx|poetry|pipenv|pdm|rye|npx|pnpm|npm|yarn|bunx|direnv|doppler|op|caffeinate|flock|stdbuf|setsid|xargs)$/;
/** Larger code is not read: it is not a job's own script. */
const CODE_BYTES_MAX = 512 * 1024;
const SHELL = /\.(sh|bash|zsh)$/i;
const CODE = /\.(py|pyw|[cm]?[jt]sx?|sh|bash|zsh|rb|pl)$/i;

export interface Found extends Candidate {
  /** Named by the prompt or by followed code, so a proposal cannot leave it out. */
  coded: boolean;
}

export interface Followed {
  /** Where the job runs; null when it could not be told, or is the home folder. */
  folder: string | null;
  /** The folders of the job's own scripts: what may be named there is its own. */
  jobDirs: string[];
  cwd: string;
  candidates: Map<string, Found>;
  /** The Python and JavaScript files followed. */
  sources: SourceFile[];
  facts: SourceFacts;
  shell: ShellRead & { env: string[] };
  /** Files the job starts itself. */
  runs: Set<string>;
  /** Path → what was seen there, to tell when it changes. */
  stamps: Record<string, string | null>;
  notes: string[];
  /** Everything read, for checking a name a proposal adds. */
  seenText: string;
}

export interface FollowInput {
  prompt: string;
  past: PastRuns;
  projectPath: string | null;
  home: string;
  privateDirs: readonly string[];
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

/** Command lines written in the prompt, and every word of it spelled like a file. */
function promptNames(prompt: string): { lines: string[]; words: string[] } {
  const lines = [...prompt.matchAll(/```[\w-]*\n([\s\S]*?)```|`([^`\n]+)`/g)].flatMap((m) => (m[1] ?? m[2] ?? '').split('\n'));
  const words = [...prompt.matchAll(/(?:~\/|\/|\.\.?\/)?[\w@.+-]+(?:\/[\w@.+-]+)*/g)]
    .filter((m) => prompt.slice(m.index - 3, m.index) !== '://' && prompt[m.index - 1] !== '/')
    .map((m) => m[0].replace(/[.]+$/, ''))
    .filter((w) => /[\w-]\.[A-Za-z0-9]{1,8}$/.test(w) || /^(~|\.\.?)?\/.+\/./.test(w));
  return { lines: lines.filter((l) => l.trim()), words };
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

  // The job folder: where its program is, or where it changes to before running.
  const starts = past.firstCommands.filter((c) => c.turn < past.runTurns);
  const prompted = promptNames(input.prompt);
  const promptShell = prompted.lines.map((line) => shellCommands(line, { home, cwd: chatCwd ?? projectPath ?? home }));
  const folders = (starts.length ? starts : promptShell.flatMap((s) => s.commands).map((c) => ({ ...c, turn: 0 }))).flatMap((c) => {
    if (chatCwd && c.cwd !== chatCwd) return [c.cwd];
    const script = scriptOf(c, home);
    return script && isFileThere(script) ? [posix.dirname(script)] : [];
  });
  const named = prompted.words.map((w) => (w.startsWith('~/') ? posix.join(home, w.slice(2)) : w)).filter((w) => w.startsWith('/') && CODE.test(w) && isFileThere(w));
  const chosen = commonest(folders.filter(usableFolder)) ?? commonest(named.map((p) => posix.dirname(p)).filter(usableFolder));
  const folder = projectPath ? null : chosen;
  const cwd = projectPath ?? folder ?? (chatCwd && under(home, chatCwd) ? chatCwd : home);
  const where: Where = { home, cwd };

  const candidates = new Map<string, Found>();
  const stamps: Record<string, string | null> = {};
  const notes = new Set<string>();
  /** Why a named file was not taken; said only when nothing else took it. */
  const skipped = new Map<string, string>();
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

  const runs = new Set<string>();
  const queue: string[] = [];
  const follow = (path: string) => {
    if (isFileThere(path) && !queue.includes(path)) queue.push(path);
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

  const fromPrompt = (path: string, code: boolean) => {
    if (!isFileThere(path)) return false;
    if (!under(home, path)) return true;
    add(path, { read: true, coded: true, needed: code }, 'Named in the prompt');
    if (code) {
      runs.add(path);
      follow(path);
    }
    return true;
  };
  for (const shell of promptShell) {
    for (const c of shell.commands) {
      const script = scriptOf(c, home);
      if (script) fromPrompt(posix.resolve(cwd, posix.relative(c.cwd, script)), true);
    }
    for (const path of shell.writes) if (isFileThere(path)) add(path, { write: true, coded: true }, 'Written by a command in the prompt');
  }
  for (const word of prompted.words) {
    const full = posix.resolve(cwd, word.startsWith('~/') ? posix.join(home, word.slice(2)) : word);
    fromPrompt(full, CODE.test(word) && /\b(run|execute)\b/i.test(input.prompt));
  }

  const total = past.runs;
  for (const [path, count] of past.reads) {
    if (!under(home, path) || !isFileThere(path)) continue;
    add(path, { read: true }, `Read in ${count} of ${total} past runs`);
  }
  for (const path of past.writes) {
    // Code edited once in a chat is not something the job writes.
    if (!under(home, path) || !isFileThere(path) || stateNameProblem(path)) continue;
    add(path, { write: true }, 'Written in a past run');
  }

  // Where its scripts are, not where it changes to: `cd ~/dev && python3 job/check.py` does not make `~/dev` its own.
  const jobDirs = [...new Set([...runs].map((script) => posix.dirname(script)).filter(usableFolder))];
  const own = (path: string) => jobDirs.some((dir) => under(dir, path)) || (projectPath !== null && under(projectPath, path));
  const sources: SourceFile[] = [];
  const shell: Followed['shell'] = { commands: [], reads: [], writes: [], partial: false, env: [] };
  for (const command of past.commands) {
    const name = posix.basename(command.argv[0]!);
    if (command.turn < past.runTurns && LAUNCHERS.test(name) && !scriptOf(command, home)) notes.add(`What ${name} starts could not be followed: what it uses may be missing`);
  }
  if (past.partial) notes.add('Part of some past commands could not be read: what they touch may be missing');
  const texts: string[] = [input.prompt];
  const loaded = new Set<string>();
  let facts: SourceFacts = { paths: [], env: [], hosts: [], programs: [], unread: [] };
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
    if (ref.from !== path && !own(path) && !(mine && ref.opened)) {
      if (there) skipped.set(path, `${path} is named by ${names(ref.from)}${mine ? ' but not opened there' : ', which is outside the job folder'}, so it was not added`);
      return;
    }
    if (ref.from !== path && !mine) {
      if (there) skipped.set(path, `${path} is named by ${names(ref.from)}, which is outside the job folder, so it was not added`);
      return;
    }
    add(path, { read: !ref.write, write: ref.write, coded: ref.opened }, `${ref.write ? 'Written' : ref.opened ? 'Opened' : 'Named'} by ${names(ref.from)}`);
    if (!ref.write && ref.opened && SHELL.test(path)) follow(path);
  };

  for (let round = 0; round < 6; round += 1) {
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
      const lang = languageOf(path);
      const isShell = !lang && (SHELL.test(path) || /^#!.*\b(ba|z|da)?sh\b/.test(text));
      if (lang) sources.push(new SourceFile(path, text, lang, where));
      else if (!isShell && /^#!.*\bpython/.test(text)) sources.push(new SourceFile(path, text, 'py', where));
      else if (!isShell) notes.add(`${path} is code of a kind that is not read, so what it uses may be missing`);
      if (!isShell) continue;
      const read = shellCommands(text, where);
      shell.commands.push(...read.commands);
      shell.env.push(...read.env);
      shell.partial ||= read.partial;
      for (const file of read.reads) collect({ candidates: [file], from: path, line: 0, write: false, import: false, opened: true });
      for (const file of read.writes) collect({ candidates: [file], from: path, line: 0, write: true, import: false, opened: true });
      for (const c of read.commands) {
        const script = scriptOf(c, home);
        if (script && isFileThere(script) && under(home, script)) {
          add(script, { read: true, coded: true, needed: true }, `Run by ${names(path)}`);
          if (runs.has(path)) runs.add(script);
          follow(script);
        }
      }
      if (read.partial) notes.add(`Part of ${names(path)} could not be read: what it touches may be missing`);
    }
    facts = readSources(sources);
    for (const ref of facts.paths) collect(ref);
  }
  if (queue.length > loaded.size) notes.add(`Only the first ${FOLLOW_MAX} files of code were read`);
  for (const unread of facts.unread) notes.add(`${unread}: what it touches may be missing`);

  for (const [path, note] of skipped) if (!candidates.has(path)) notes.add(note);

  return { folder, jobDirs, cwd, candidates, sources, facts, shell, runs, stamps, notes: [...notes], seenText: texts.join('\n') };
}
