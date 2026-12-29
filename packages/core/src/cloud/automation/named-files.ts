/**
 * The files an automation names for its cloud runs
 * (docs/system/cloud-automations-grant.md): each one by its full path, never a
 * folder, a glob or a link, and nothing is ever listed. The Mac checks a file
 * every time it reads it; the host repeats the checks that need no disk.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, type Stats } from 'node:fs';
import { basename, extname, isAbsolute, posix } from 'node:path';
import type { AutomationFileRole } from './types.js';

export class NamedFileError extends Error {}

const HIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;
/** Folders that hold credentials, Sideboard's own data, or files the Mac runs by itself. */
const REFUSED_FOLDERS = new Set(['.ssh', '.aws', '.gnupg', '.git', '.sideboard', 'keychains', 'launchagents', 'launchdaemons']);

/** A state file is data: Sideboard writes these back to the Mac, so none may be anything that runs. */
const CODE_EXTENSIONS = new Set(
  (
    'app applescript awk bash bat bin c cc cjs class clj cmd command cpp csh cts dll dylib egg elf erl ex exe exs ' +
    'fish go h jar java js jsx kt ksh lua m mjs mk mts nix node pl plist pm ps1 psm1 pth py pyc pyd pyo pyw pyz r rb ' +
    'rs scala scpt sed sh so swift tcl tool ts tsx vbs wasm whl workflow zsh'
  ).split(' '),
);
const CODE_NAMES = new Set(
  (
    'makefile dockerfile rakefile gemfile justfile .envrc .zshrc .zshenv .zprofile .zlogin .zlogout ' +
    '.bashrc .bash_profile .bash_login .bash_logout .profile .kshrc .cshrc .tcshrc .login'
  ).split(' '),
);

/** Null when the path may be named. No disk access, so the host asks the same. */
export function namedPathProblem(path: unknown, home: string): string | null {
  if (typeof path !== 'string' || !path) return 'A file needs a path';
  if (path.length > 1024 || HIDDEN_CHARS.test(path)) return 'A file path has hidden characters or is too long';
  if (/[*?]/.test(path)) return `Name each file: ${path} looks like a pattern`;
  if (!isAbsolute(path) || posix.normalize(path) !== path || path.endsWith('/')) return `Not a full path to a file: ${path}`;
  if (!path.startsWith(`${home.replace(/\/+$/, '')}/`)) return `Only files under your home folder can be sent: ${path}`;
  const folder = path.split('/').find((part) => REFUSED_FOLDERS.has(part.toLowerCase()));
  if (folder) return `Nothing in a ${folder} folder is sent: ${path}`;
  return null;
}

/** Null when the name can hold data only. */
export function stateNameProblem(path: string): string | null {
  const ext = extname(path).slice(1).toLowerCase();
  if (CODE_EXTENSIONS.has(ext) || CODE_NAMES.has(basename(path).toLowerCase())) {
    return `A state file holds data only, not code: ${path}`;
  }
  return null;
}

export interface NamedFile {
  path: string;
  bytes: Buffer;
  mtimeMs: number;
  /** The newer of the content and metadata change times: nothing sets the second by hand. */
  changedMs: number;
  /** Changes when the file is rewritten or replaced. */
  stamp: string;
}

export interface NamedFileRules {
  home: string;
  role: AutomationFileRole;
  maxBytes: number;
  /** Real paths of folders nothing is read from (Sideboard's data folders). */
  privateDirs?: readonly string[];
}

const stampOf = (stat: Stats): string => `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;

/** The checks that need the disk. Throws {@link NamedFileError}. */
function lookAt(path: string, rules: NamedFileRules): Stats {
  const problem = namedPathProblem(path, rules.home) ?? (rules.role === 'state' ? stateNameProblem(path) : null);
  if (problem) throw new NamedFileError(problem);
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch {
    throw new NamedFileError(`No such file: ${path}`);
  }
  if (stat.isSymbolicLink()) throw new NamedFileError(`A link is never followed. Name the file itself: ${path}`);
  if (stat.isDirectory()) throw new NamedFileError(`A folder is never sent. Name each file: ${path}`);
  if (!stat.isFile()) throw new NamedFileError(`Not a plain file: ${path}`);
  if (stat.nlink > 1) throw new NamedFileError(`A hard link can stand for any file, so it is not sent: ${path}`);
  // Also catches a linked parent folder, and a name typed in another case.
  if (realpathSync.native(path) !== path) {
    throw new NamedFileError(`The path goes through a link or is spelled differently on disk: ${path}`);
  }
  if ((rules.privateDirs ?? []).some((dir) => `${path}/`.startsWith(`${dir}/`))) {
    throw new NamedFileError(`Sideboard’s own data is never sent: ${path}`);
  }
  if (rules.role === 'state' && stat.mode & 0o111) throw new NamedFileError(`A state file cannot be executable: ${path}`);
  if (stat.size > rules.maxBytes) throw new NamedFileError(`Too large to send (${stat.size} bytes): ${path}`);
  return stat;
}

/** Checked, and read without following a link that appeared since. */
export function readNamedFile(path: string, rules: NamedFileRules): NamedFile {
  const seen = lookAt(path, rules);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.ino !== seen.ino || stat.size > rules.maxBytes) {
      throw new NamedFileError(`The file changed while it was read: ${path}`);
    }
    const bytes = readFileSync(fd);
    if (rules.role === 'state' && bytes.subarray(0, 2).toString() === '#!') {
      throw new NamedFileError(`A state file cannot be a script: ${path}`);
    }
    return { path, bytes, mtimeMs: Math.floor(stat.mtimeMs), changedMs: Math.max(stat.mtimeMs, stat.ctimeMs), stamp: stampOf(stat) };
  } finally {
    closeSync(fd);
  }
}

/** The stamp {@link readNamedFile} would return, without reading. Null when the file cannot be sent. */
export function namedFileStamp(path: string): string | null {
  try {
    return stampOf(lstatSync(path));
  } catch {
    return null;
  }
}
