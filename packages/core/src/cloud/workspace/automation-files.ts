/**
 * The run folder inside an automation's machine: the Mac's paths, source files
 * the run cannot change, state files it can, with their modification times.
 * Root does this, so nothing here follows a link a run could have left.
 */
import {
  chmodSync,
  chownSync,
  closeSync,
  constants,
  fstatSync,
  lchownSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  utimesSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { MAX_NOTIFICATIONS, NOTIFICATION_BYTES, STATE_LIMIT_BYTES, stateFileProblem } from '../automation/sandbox.js';
import type { AutomationBundle, AutomationFile, AutomationGrant } from '../automation/types.js';

export type RunUser = { uid: number; gid: number };

export function statOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Folders from the home folder down to `dir`. Each is root's and sticky: the run
 * can add files (a script writes beside its state), never rename or remove ours.
 */
function makeFolders(home: string, dir: string): void {
  let at = home;
  for (const part of posix.relative(home, dir).split('/').filter(Boolean)) {
    at = join(at, part);
    const stat = statOrNull(at);
    if (!stat) {
      mkdirSync(at);
      chmodSync(at, 0o1777);
    } else if (!stat.isDirectory()) throw new Error(`Not a folder: ${at}`);
  }
}

/** `home` is already there and empty. */
export function layOut(bundle: AutomationBundle, user: RunUser): void {
  const { grant } = bundle;
  chmodSync(grant.home, 0o1777);
  makeFolders(grant.home, grant.cwd);
  // Every state file's folder, present or not: a first run may create one.
  for (const path of [...grant.sourceFiles, ...grant.stateFiles]) makeFolders(grant.home, dirname(path));
  for (const file of bundle.files) {
    const bytes = Buffer.from(file.bytes, 'base64url');
    // A source file with a `#!` line may be the command itself.
    const mode = file.role === 'state' ? 0o644 : bytes.subarray(0, 2).toString() === '#!' ? 0o555 : 0o444;
    writeFileSync(file.path, bytes, { flag: 'wx', mode });
    chmodSync(file.path, mode);
    if (file.role === 'state') chownSync(file.path, user.uid, user.gid);
    // Node reads a negative time as now.
    const mtime = Math.max(0, file.mtimeMs) / 1000;
    utimesSync(file.path, mtime, mtime);
  }
}

/** Before an attempt: a state file put back after a crash is root's again, and the run must be able to write it. */
export function ownStateFiles(grant: AutomationGrant, user: RunUser): void {
  for (const path of grant.stateFiles) if (statOrNull(path)?.isFile()) lchownSync(path, user.uid, user.gid);
}

/** Null: not there. Every folder from `grant.home` down to it must still be one. */
export function readStateFile(grant: Pick<AutomationGrant, 'home'>, path: string, user: RunUser, room: number): AutomationFile | null {
  let at = grant.home;
  for (const part of posix.relative(grant.home, dirname(path)).split('/').filter(Boolean)) {
    at = join(at, part);
    if (!statOrNull(at)?.isDirectory()) throw new Error(`${at} is no longer a folder`);
  }
  if (!statOrNull(path)) return null;
  // Not through a link, and never a pipe: the run left this, root reads it.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== user.uid || stat.nlink !== 1) throw new Error(`${path} is not a plain file the run wrote`);
    if (stat.size > room) throw new Error(`the state files are over ${STATE_LIMIT_BYTES / 1024 / 1024} MB together`);
    const bytes = readFileSync(fd);
    const problem = stateFileProblem(path, bytes);
    if (problem) throw new Error(problem);
    // Whole milliseconds, as the host's store takes them; the disk keeps finer.
    return { path, role: 'state', mtimeMs: Math.max(0, Math.round(stat.mtimeMs)), bytes: bytes.toString('base64url') };
  } finally {
    closeSync(fd);
  }
}

/** The named state files as one set, or why there is none: the set is kept whole or not at all. */
export function collectState(grant: AutomationGrant, user: RunUser): { files: AutomationFile[] } | { problem: string } {
  const files: AutomationFile[] = [];
  let room = STATE_LIMIT_BYTES;
  try {
    for (const path of grant.stateFiles) {
      const file = readStateFile(grant, path, user, room);
      // Every one was there at the start.
      if (!file) throw new Error(`the run removed ${path}`);
      room -= Buffer.byteLength(file.bytes, 'base64url');
      files.push(file);
    }
  } catch (err) {
    return { problem: err instanceof Error ? err.message : String(err) };
  }
  return { files };
}

/** What the `osascript` stand-in wrote, one base64 line a call. */
export function readNotifications(path: string): string[] {
  let text: string;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return [];
      text = readFileSync(fd).subarray(0, 256 * 1024).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
  return text
    .split('\n')
    .filter(Boolean)
    .slice(0, MAX_NOTIFICATIONS)
    .map((line) => Buffer.from(line, 'base64').subarray(0, NOTIFICATION_BYTES).toString('utf8').trim());
}
