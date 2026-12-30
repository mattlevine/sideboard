/**
 * Read-only access to a file outside the chat's folder, for a link the person
 * clicks in the desktop window.
 *
 * Only the window's IPC reaches this. It is not an orchestrator method on
 * purpose: the phone, the relay, and agent tools go through the orchestrator,
 * whose reads stay inside the workspace (docs/system/safety.md).
 */
import { statSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import { readWorktreeFile } from '@sideboard-ai/core';

/** The reader loads the whole file before capping it, so refuse a huge one. */
export const OUTSIDE_FILE_MAX_BYTES = 20_000_000;

function statAbsolute(path: unknown) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return null;
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

export function statOutsideFile(path: string): 'file' | 'dir' | 'missing' {
  const st = statAbsolute(path);
  if (st?.isFile()) return 'file';
  return st?.isDirectory() ? 'dir' : 'missing';
}

export function readOutsideFile(path: string): ReturnType<typeof readWorktreeFile> {
  const st = statAbsolute(path);
  if (!st) throw new Error(`File not found: ${path}`);
  if (st.isDirectory()) throw new Error(`Not a file: ${path}`);
  if (st.size > OUTSIDE_FILE_MAX_BYTES) {
    throw new Error(`File is too large to open here: ${path}`);
  }
  return { ...readWorktreeFile(dirname(path), basename(path)), path };
}
