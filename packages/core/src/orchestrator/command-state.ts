/**
 * Set-aside copies of a command automation's state files. A script records what
 * it has seen there, so a run that crashes, is cut off or cannot be reported
 * gets them put back and the next run finds the same things again. The copy is
 * kept until the output is in the chat or Needs you.
 */
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { join } from 'node:path';
import { appDataDir } from '../store/paths.js';
import { PRIVATE_FILE_MODE } from '../store/private-file.js';

/** All of one automation's state files together. */
export const STATE_MAX_BYTES = 50 * 1024 * 1024;

type HeldFile =
  | { path: string; present: false }
  | { path: string; present: true; mode: number; atimeMs: number; mtimeMs: number };

export function commandStateDir(id: string): string {
  return join(appDataDir(), 'command-state', id.replace(/[^A-Za-z0-9-]/g, ''));
}

const manifestPath = (id: string) => join(commandStateDir(id), 'manifest.json');

function statOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export function holdsState(id: string): boolean {
  return existsSync(manifestPath(id));
}

/** Copy the files aside before a run. Throws, so nothing runs, when one cannot be kept. */
export function holdState(id: string, files: readonly string[]): void {
  dropState(id);
  if (!files.length) return;
  const dir = commandStateDir(id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let total = 0;
  const held = files.map((path, index): HeldFile => {
    const stat = statOrNull(path);
    if (!stat) return { path, present: false };
    if (!stat.isFile()) throw new Error(`Not a plain file: ${path}`);
    total += stat.size;
    if (total > STATE_MAX_BYTES) {
      throw new Error(`The state files are over ${STATE_MAX_BYTES / 1024 / 1024} MB together.`);
    }
    const copy = join(dir, String(index));
    copyFileSync(path, copy);
    chmodSync(copy, PRIVATE_FILE_MODE);
    return { path, present: true, mode: stat.mode & 0o777, atimeMs: stat.atimeMs, mtimeMs: stat.mtimeMs };
  });
  // Written last: a half-made copy has no manifest and is never restored.
  const tmp = `${manifestPath(id)}.tmp`;
  writeFileSync(tmp, JSON.stringify(held), { mode: PRIVATE_FILE_MODE });
  renameSync(tmp, manifestPath(id));
}

function restoreFile(file: HeldFile, copy: string): void {
  if (!file.present) {
    const stat = statOrNull(file.path);
    if (stat && !stat.isDirectory()) rmSync(file.path, { force: true });
    return;
  }
  // Beside the file and renamed over it: a link put there meanwhile is replaced, not followed.
  const tmp = `${file.path}.sideboard-restore`;
  rmSync(tmp, { force: true });
  try {
    copyFileSync(copy, tmp, constants.COPYFILE_EXCL);
    chmodSync(tmp, file.mode);
    utimesSync(tmp, file.atimeMs / 1000, file.mtimeMs / 1000);
    renameSync(tmp, file.path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Put the files back as they were before the run. The copy stays. */
export function restoreState(id: string): void {
  if (!holdsState(id)) return;
  const failed: string[] = [];
  const held = JSON.parse(readFileSync(manifestPath(id), 'utf8')) as HeldFile[];
  held.forEach((file, index) => {
    try {
      restoreFile(file, join(commandStateDir(id), String(index)));
    } catch (err) {
      failed.push(`${file.path} (${err instanceof Error ? err.message : String(err)})`);
    }
  });
  if (failed.length) throw new Error(`Could not put the state files back: ${failed.join('; ')}`);
}

export function dropState(id: string): void {
  rmSync(commandStateDir(id), { recursive: true, force: true });
}
