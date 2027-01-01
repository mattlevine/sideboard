/**
 * Root's work for a cloud run's files (docs/system/cloud-automations-prompts.md).
 * The Mac's home folder is made at its own path and the checkout is mounted at
 * the project's, so `~` and every path mean what they mean on the Mac. Files
 * the run reads are root's in sticky folders, which the agent cannot change,
 * rename or replace; state files are its own. A record in root's folder says
 * what was laid: nothing the run could write is believed.
 *
 * Clear (before the checkout's reset) → lay (after setup) → the approved
 * command → the turn → collect.
 */
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  lstatSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join, posix } from 'node:path';
import { STATE_BYTES_MAX } from '../automation/grant.js';
import type { RunCommand } from '../automation/run-uses.js';
import type { AutomationFile } from '../automation/types.js';
import { readStateFile, statOrNull, type RunUser } from './automation-files.js';
import { freshHome, sweep } from './run-folder-home.js';
import type { RunSys } from './run-folder-sys.js';
import { macPathSegments } from './mac-path.js';
import { parseRunBundle, RUN_MISSING_MAX, type RunBundle, type RunCommandRecord } from './run-folder-wire.js';
import { missingPaths, tracedMisses } from './run-trace.js';

export type LaidRun = {
  v: 1;
  run: string;
  /** The Mac's home folder and the project's, at their Mac paths. */
  home: string;
  macPath: string | null;
  /** Where the run starts. */
  cwd: string;
  /** Files put in the checkout, relative to it: the next reset puts it right. */
  laid: string[];
  /** What root took in the checkout, relative to it: given back before the next reset. */
  taken: string[];
  state: string[];
  /** State files the Mac had not written: the run may leave them unwritten. */
  absent: string[];
  listed: string[];
  command: RunCommand | null;
  commandRan?: RunCommandRecord;
  /** The run's home is gone, and only `laid` is still true. */
  cleared?: true;
};

const under = (folder: string, path: string): boolean => path === folder || path.startsWith(`${folder}/`);
const recordPath = (sys: RunSys) => join(sys.dir, 'run.json');
const tracePath = (sys: RunSys, name: 'turn' | 'command') => join(sys.dir, 'trace', name);

export function readLaid(sys: RunSys): LaidRun | null {
  try {
    const r = JSON.parse(readFileSync(recordPath(sys), 'utf8')) as LaidRun;
    return r.v === 1 ? r : null;
  } catch {
    return null;
  }
}

function writeLaid(sys: RunSys, record: LaidRun): void {
  const tmp = `${recordPath(sys)}.tmp`;
  writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  renameSync(tmp, recordPath(sys));
}

function ensureDir(sys: RunSys): void {
  mkdirSync(sys.dir, { recursive: true });
  chmodSync(sys.dir, 0o755);
}

const real = (sys: RunSys, macPath: string) => `${sys.root}${macPath}`;
/** The mounted folder a Mac path is in: the walk to it starts there. */
const baseOf = (at: Pick<LaidRun, 'home' | 'macPath'>, path: string): string => (at.macPath && under(at.macPath, path) ? at.macPath : at.home);

function isMounted(sys: RunSys, path: string): boolean {
  return sys.mounts().includes(path);
}

function unmountAll(sys: RunSys, record: LaidRun): void {
  for (const path of [record.macPath, record.home]) {
    if (!path) continue;
    for (let i = 0; i < 8 && isMounted(sys, real(sys, path)); i++) sys.unmount(real(sys, path));
  }
}

/**
 * What root took in the checkout is the agent's again, so the reset can change
 * it. Each is first root's again, parents first, so none can be swapped for a
 * link; then the deepest first, its mode set before it is handed over.
 */
function giveBack(sys: RunSys, taken: readonly string[]): void {
  const depth = (rel: string) => (rel ? rel.split('/').length : 0);
  const dirs = new Set<string>();
  const held: { at: string; mode: number }[] = [];
  for (const rel of [...taken].sort((a, b) => depth(a) - depth(b))) {
    // Never through a link: only what is under a folder held just now.
    if (rel && !dirs.has(posix.dirname(rel) === '.' ? '' : posix.dirname(rel))) continue;
    const at = rel ? join(sys.checkout, rel) : sys.checkout;
    if (!statOrNull(at)) continue;
    sys.chown(at, 0, 0);
    const stat = lstatSync(at);
    if (stat.isDirectory()) {
      chmodSync(at, 0o1777);
      dirs.add(rel);
      held.push({ at, mode: 0o755 });
    } else if (stat.isFile() && stat.nlink === 1) held.push({ at, mode: stat.mode & 0o111 ? 0o755 : 0o644 });
    else if (stat.isSymbolicLink()) sys.chown(at, sys.agent.uid, sys.agent.gid);
  }
  release(sys, held);
}

/** Deepest first: while one changes hands, its parents are still root's. */
function release(sys: RunSys, held: readonly { at: string; mode: number }[]): void {
  for (const { at, mode } of [...held].reverse()) {
    chmodSync(at, mode);
    sys.chown(at, sys.agent.uid, sys.agent.gid);
  }
}

/**
 * Nothing of an earlier run is left to act: its processes, its mounts, its
 * hold on the checkout, its home. Returns the files it put in the checkout,
 * until the next run is laid. Safe to call again.
 */
export function clearRun(sys: RunSys, stores = false): { laid: string[] } {
  ensureDir(sys);
  sys.endProcesses(sys.agent.uid);
  sys.endProcesses(sys.runner.uid);
  const record = readLaid(sys);
  if (record) {
    unmountAll(sys, record);
    giveBack(sys, record.taken);
    writeLaid(sys, { ...record, cleared: true });
  }
  freshHome(sys);
  sweep(sys, stores);
  rmSync(join(sys.dir, 'trace'), { recursive: true, force: true });
  rmSync(join(sys.dir, 'store'), { recursive: true, force: true });
  return { laid: record?.laid ?? [] };
}

/** The mounts, which a restart of the machine drops. Safe to call again. */
export function mountRun(sys: RunSys): LaidRun | null {
  const record = readLaid(sys);
  if (!record || record.cleared) return null;
  const home = real(sys, record.home);
  if (!isMounted(sys, home)) {
    mkdirSync(home, { recursive: true });
    if (!statOrNull(home)?.isDirectory()) throw new Error(`${record.home} is not a folder here`);
    sys.mount(join(sys.dir, 'home'), home);
  }
  if (record.macPath) {
    const target = real(sys, record.macPath);
    if (!isMounted(sys, target)) {
      // Root's all the way first: a mount follows a link.
      if (under(record.home, record.macPath)) hold(sys, record.home, record.macPath);
      else mkdirSync(target, { recursive: true });
      sys.mount(sys.checkout, target);
    }
  }
  return record;
}

/**
 * Every folder from `base` down to `dir` (Mac paths), made where it is not
 * there and root's and sticky, one level at a time: a level is root's, in a
 * folder that is already, before anything is made or changed inside it, so
 * nothing running meanwhile can swap one for a link under root's hand. `base`
 * is a mount point or in root's own folder, and cannot be replaced. A link on
 * the way refuses the run.
 */
function hold(sys: RunSys, base: string, dir: string): string[] {
  const chain = [base];
  for (const part of posix.relative(base, dir).split('/').filter(Boolean)) chain.push(posix.join(chain.at(-1)!, part));
  chain.forEach((path, i) => {
    const at = real(sys, path);
    const refused = () => new Error(`a link or a file in the repository is in the way of the folder ${path}`);
    if (i > 0) {
      const stat = statOrNull(at);
      if (!stat) mkdirSync(at, { mode: 0o755 });
      else if (!stat.isDirectory()) throw refused();
    }
    sys.chown(at, 0, 0);
    // Again, now that it cannot change: `chmod` follows a link.
    if (!(i > 0 ? lstatSync(at) : statSync(at)).isDirectory()) throw refused();
    chmodSync(at, 0o1777);
  });
  return chain;
}

function writeRunFile(sys: RunSys, file: AutomationFile, owner: RunUser | null): void {
  const path = real(sys, file.path);
  const stat = statOrNull(path);
  if (stat?.isDirectory()) throw new Error(`a folder in the repository is in the way of the file ${file.path}`);
  // The repository's own copy, or a link: what the Mac has is what the run sees.
  if (stat) rmSync(path);
  const bytes = Buffer.from(file.bytes, 'base64url');
  const script = bytes.subarray(0, 2).toString() === '#!';
  const mode = file.role === 'state' ? 0o644 : script ? 0o555 : 0o444;
  writeFileSync(path, bytes, { flag: 'wx', mode });
  chmodSync(path, mode);
  // Node reads a negative time as now.
  const mtime = Math.max(0, file.mtimeMs) / 1000;
  utimesSync(path, mtime, mtime);
  // Last: once it is another's, it can be swapped for a link.
  sys.chown(path, owner?.uid ?? 0, owner?.gid ?? 0);
}

/** The run's files at the Mac's paths. {@link clearRun} and the reset come first. */
export function layRun(sys: RunSys, bundle: RunBundle, macPath: string | null): LaidRun {
  const { uses, home } = bundle;
  const segments = home.split('/');
  if (segments.length !== 3 || segments[1] !== 'Users' || !segments[2] || segments[2] === '.' || segments[2] === '..') {
    throw new Error('the home folder of the Mac is not one this can make');
  }
  if (macPath !== null && !macPathSegments(macPath)) throw new Error('the project’s folder on the Mac is not one this can make');
  sys.checkTrace();
  ensureDir(sys);
  const at = { home, macPath };
  const cwd = uses.folder ?? macPath ?? home;
  const inCheckout = (path: string) => macPath !== null && under(macPath, path);
  const relative = (path: string) => posix.relative(macPath!, path);
  const files = [...uses.source, ...uses.instructions, ...uses.state];
  const starts = [cwd, uses.command?.cwd].filter((d): d is string => Boolean(d));
  // Root takes, in the checkout, what holds a file and, for the command's own user, where the command starts.
  const taken = new Set<string>();
  const take = (rel: string) => {
    for (let at = rel; ; at = posix.dirname(at) === '.' ? '' : posix.dirname(at)) {
      taken.add(at);
      if (!at) return;
    }
  };
  for (const file of files.filter(inCheckout)) take(relative(file));
  if (uses.command && inCheckout(uses.command.cwd)) take(relative(uses.command.cwd));
  const sent = new Set(bundle.files.map((f) => f.path));
  const record: LaidRun = {
    v: 1,
    run: bundle.run,
    home,
    macPath,
    cwd,
    laid: files.filter(inCheckout).map(relative),
    taken: [...taken],
    state: uses.state,
    absent: uses.state.filter((p) => !sent.has(p)),
    listed: files,
    command: uses.command,
  };
  // Made by the clear before; on a volume that has had none, here.
  if (!statOrNull(join(sys.dir, 'home'))) freshHome(sys);
  // Written before anything is taken, so a run cut short here is still cleared.
  writeLaid(sys, record);
  mountRun(sys);

  // Held: the home and the way to the project, so nothing moves them; then the way to each file.
  hold(sys, home, macPath && under(home, macPath) ? posix.dirname(macPath) : home);
  for (const file of files) hold(sys, baseOf(at, file), posix.dirname(file));
  // Where the run and its command start. In the checkout, what root does not take is the agent's again.
  for (const dir of starts) {
    const spare = hold(sys, baseOf(at, dir), dir).filter((d) => inCheckout(d) && !taken.has(relative(d)));
    release(sys, spare.map((d) => ({ at: real(sys, d), mode: 0o755 })));
  }
  const stateOwner = uses.command ? sys.runner : sys.agent;
  for (const file of bundle.files) writeRunFile(sys, file, file.role === 'state' ? stateOwner : null);
  for (const path of record.absent) {
    const stat = statOrNull(real(sys, path));
    if (stat && !stat.isDirectory()) rmSync(real(sys, path));
  }
  // The checkout's top folder may be root's now, and the command's user never owned it.
  if (macPath) sys.trust([sys.checkout, real(sys, macPath)]);

  mkdirSync(join(sys.dir, 'trace'), { recursive: true });
  chmodSync(join(sys.dir, 'trace'), 0o755);
  writeFileSync(tracePath(sys, 'turn'), '', { mode: 0o600 });
  sys.chown(tracePath(sys, 'turn'), sys.agent.uid, sys.agent.gid);
  return record;
}

const TRACE_BYTES = 32 * 1024 * 1024;

/** The end of a trace, never through a link. */
function readTrace(path: string): string {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return '';
      const bytes = Buffer.alloc(Math.min(stat.size, TRACE_BYTES));
      readSync(fd, bytes, 0, bytes.length, stat.size - bytes.length);
      return bytes.toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}

function missingOf(sys: RunSys, record: LaidRun): string[] {
  const paths = [...tracedMisses(readTrace(tracePath(sys, 'command'))), ...tracedMisses(readTrace(tracePath(sys, 'turn')))];
  return missingPaths(sys.root ? paths.map((p) => (p.startsWith(`${sys.root}/Users/`) ? p.slice(sys.root.length) : p)) : paths, {
    home: record.home,
    // The same folders by the machine's own names.
    aliases: [...(record.macPath ? [[sys.checkout, record.macPath] as const] : []), [join(sys.dir, 'home'), record.home] as const],
    listed: record.listed,
    max: RUN_MISSING_MAX,
  });
}

export type CollectedRun = {
  run: string;
  state: AutomationFile[] | null;
  /** Why a counted run's state could not be taken. */
  problem: string | null;
  command: RunCommandRecord | null;
  missing: string[];
};

/** The set of state files, whole or not at all. */
function stateOf(sys: RunSys, record: LaidRun): AutomationFile[] {
  const owner = record.command ? sys.runner : sys.agent;
  const files: AutomationFile[] = [];
  let room = STATE_BYTES_MAX;
  for (const path of record.state) {
    // readStateFile walks from the mounted folder, so a link put on the way is refused.
    const file = readStateFile({ home: real(sys, baseOf(record, path)) }, real(sys, path), owner, room);
    if (!file) {
      if (record.absent.includes(path)) continue;
      throw new Error(`the run removed ${path}`);
    }
    room -= Buffer.byteLength(file.bytes, 'base64url');
    files.push({ ...file, path });
  }
  return files;
}

/**
 * After the turn. `counted`: it ended well; only then, and only with the command
 * counted, is there state. `end`: no other chat is working, so whatever the turn
 * left running is ended first.
 */
export function collectRun(sys: RunSys, counted: boolean, end: boolean): CollectedRun | null {
  // Nothing of the turn may still be writing.
  if (end) sys.endProcesses(sys.agent.uid);
  sys.endProcesses(sys.runner.uid);
  const record = mountRun(sys);
  if (!record) return null;
  const command = record.commandRan ?? null;
  let state: AutomationFile[] | null = null;
  let problem: string | null = null;
  if (counted && (!record.command || command?.counted)) {
    try {
      state = stateOf(sys, record);
    } catch (err) {
      problem = (err as Error).message;
    }
  }
  return { run: record.run, state, problem, command, missing: missingOf(sys, record) };
}

export type RunJob =
  /** `stores`: setup runs again after this, so what it installs from goes too. */
  | { op: 'clear'; stores?: boolean }
  | { op: 'lay'; bundle: string; macPath: string | null }
  | { op: 'mount' }
  | { op: 'command'; env: Record<string, string> }
  | { op: 'collect'; counted: boolean; end: boolean };

/** What the host needs of a laid run. `tracer`: in front of an unattended agent's command line. */
export type RunPlace = Pick<LaidRun, 'run' | 'home' | 'macPath' | 'cwd' | 'state' | 'command'> & { tracer: string[] };

/** As this machine reaches them: on a real one, the Mac paths themselves. */
export const placeOf = (sys: RunSys, r: LaidRun): RunPlace => ({
  run: r.run,
  home: real(sys, r.home),
  macPath: r.macPath && real(sys, r.macPath),
  cwd: real(sys, r.cwd),
  state: r.state.map((p) => real(sys, p)),
  command: r.command,
  tracer: sys.tracer(tracePath(sys, 'turn')),
});

/** A job's bundle, checked again here: the host is not trusted to have. */
export function bundleOf(text: string): RunBundle {
  const bundle = parseRunBundle(text);
  if (!bundle) throw new Error('not a run’s files');
  return bundle;
}

export const commandTrace = (sys: RunSys): string => tracePath(sys, 'command');
export const commandRecorded = (sys: RunSys, ran: RunCommandRecord): void => {
  const record = readLaid(sys);
  if (record) writeLaid(sys, { ...record, commandRan: ran });
};
