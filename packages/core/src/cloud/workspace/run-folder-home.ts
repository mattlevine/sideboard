/**
 * The home folder a run starts with (run-folder-root.ts): a new one each run.
 * Only the chats' transcripts come with it, so no settings, memory, shell file
 * or program an earlier turn wrote is there to be read. Root does this, so
 * nothing here follows a link.
 */
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { statOrNull } from './automation-files.js';
import type { RunSys } from './run-folder-sys.js';

/** Settings in `/work/home` that a setup script's own tools would obey. */
const STARTUP_FILES = [
  '.profile',
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.zshrc',
  '.zshenv',
  '.gitconfig',
  '.config/git',
  '.config/pip',
  '.config/pnpm',
  '.pip',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.bunfig.toml',
  '.curlrc',
];

/** Where the chats' transcripts and what was handed over are; everything else in `/work/home` may be a tool's store. */
const KEPT_IN_HOME = new Set(['.claude', '.codex', '.sideboard']);

const CARRIED_FILE_BYTES = 64 * 1024 * 1024;

const isFolder = (path: string): boolean => statOrNull(path)?.isDirectory() === true;
const names = (path: string): string[] => (isFolder(path) ? readdirSync(path) : []);

/** Throws when something is mounted at or under `path`: removing it would reach through. */
export function refuseMounted(sys: RunSys, path: string): void {
  const under = sys.mounts().find((m) => m === path || m.startsWith(`${path}/`));
  if (under) throw new Error(`${under} is still mounted, so nothing is removed`);
}

/**
 * A plain file of the agent's own, or nothing: never through a link. Its owner
 * is checked too, so a folder on the way swapped for a link shows root nothing
 * that the agent could not read itself.
 */
function readPlain(path: string, owner: number): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    return stat.isFile() && stat.uid === owner && stat.nlink === 1 && stat.size <= CARRIED_FILE_BYTES ? readFileSync(fd) : null;
  } finally {
    closeSync(fd);
  }
}

/** Every file under `from/rel` that `wanted` takes, copied to the same place under `to`. */
function carry(sys: RunSys, from: string, to: string, rel: string, wanted: (parts: string[]) => boolean): void {
  for (const name of names(join(from, rel))) {
    const next = `${rel}/${name}`;
    const stat = statOrNull(join(from, next));
    if (stat?.isDirectory()) carry(sys, from, to, next, wanted);
    else if (stat?.isFile() && wanted(next.split('/')) && !statOrNull(join(to, next))) {
      const bytes = readPlain(join(from, next), sys.agent.uid);
      if (!bytes) continue;
      let at = to;
      for (const part of next.split('/').slice(0, -1)) {
        at = join(at, part);
        if (statOrNull(at)) continue;
        mkdirSync(at, { mode: 0o700 });
        sys.chown(at, sys.agent.uid, sys.agent.gid);
      }
      writeFileSync(join(to, next), bytes, { flag: 'wx', mode: 0o600 });
      sys.chown(join(to, next), sys.agent.uid, sys.agent.gid);
    }
  }
}

/** `.claude/projects/<folder>/<session>.jsonl` and what a session keeps beside it; Codex's rollout files. */
function carrySessions(sys: RunSys, from: string, to: string): void {
  if (!isFolder(from)) return;
  if (isFolder(join(from, '.claude')) && isFolder(join(from, '.claude', 'projects'))) {
    carry(sys, from, to, '.claude/projects', (p) => (p.length === 4 && p[3]!.endsWith('.jsonl')) || (p.length > 4 && (p[4] === 'subagents' || p[4] === 'tool-results')));
  }
  if (isFolder(join(from, '.codex')) && isFolder(join(from, '.codex', 'sessions'))) {
    carry(sys, from, to, '.codex/sessions', (p) => p.at(-1)!.endsWith('.jsonl'));
  }
}

/** A new `<dir>/home` in place of the last one. Nothing may be mounted on either. */
export function freshHome(sys: RunSys): void {
  const home = join(sys.dir, 'home');
  const next = join(sys.dir, 'home.new');
  refuseMounted(sys, home);
  refuseMounted(sys, next);
  rmSync(next, { recursive: true, force: true });
  // Root's alone while it is filled: nothing can put a link in the way.
  mkdirSync(next, { mode: 0o700 });
  // The last run's sessions first: a chat that went on there is newer than its copy from before any run.
  for (const from of [home, sys.workHome]) carrySessions(sys, from, next);
  chmodSync(next, 0o1777);
  rmSync(home, { recursive: true, force: true });
  renameSync(next, home);
}

/**
 * What an earlier turn could leave for this run outside the checkout and the
 * run's home. Each is removed as its owner: root would follow a link swapped in
 * on the way.
 */
export function sweep(sys: RunSys, stores = false): void {
  if (isFolder(sys.workHome)) {
    for (const rel of STARTUP_FILES) {
      const parts = rel.split('/');
      // Never through a link in the middle: the agent writes this folder.
      if (parts.length === 2 && !isFolder(join(sys.workHome, parts[0]!))) continue;
      if (statOrNull(join(sys.workHome, rel))) sys.removeAs(sys.agent, join(sys.workHome, rel));
    }
    // Setup installs again from nothing: a package store an earlier turn wrote would choose what the command runs.
    if (stores) for (const name of names(sys.workHome)) if (!KEPT_IN_HOME.has(name)) sys.removeAs(sys.agent, join(sys.workHome, name));
  }
  for (const dir of sys.shared) {
    for (const name of names(dir)) {
      const path = join(dir, name);
      const owner = [sys.agent, sys.runner].find((user) => user.uid === statOrNull(path)?.uid);
      if (owner) sys.removeAs(owner, path);
    }
  }
}
