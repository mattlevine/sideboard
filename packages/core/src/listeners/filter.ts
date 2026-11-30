import { spawn } from 'node:child_process';
import { stripNestedElectronEnv } from '../hook/nested-electron-env.js';

/**
 * Agent-writable gate beside `.sideboard/listeners/<id>/run`.
 * File name matches LISTENER_FILTER in discover.ts.
 *
 * Host offers each event line on stdin. Exit 0 keeps (wake); non-zero drops.
 * Missing filterPath keeps all (current behavior).
 */

export type ListenerFilterTarget = {
  filterPath: string | null;
  repoPath: string;
};

export type RunListenerFilter = (
  filterPath: string,
  cwd: string,
  eventLine: string,
) => Promise<number>;

/** Default: run filter via `/bin/sh` with the line on stdin (same as listener `run`). */
export function runListenerFilterScript(
  filterPath: string,
  cwd: string,
  eventLine: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', [filterPath], {
      cwd,
      env: stripNestedElectronEnv(process.env),
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    child.on('error', reject);
    const body = eventLine.endsWith('\n') ? eventLine : `${eventLine}\n`;
    try {
      child.stdin?.write(body);
      child.stdin?.end();
    } catch (err) {
      reject(err);
      return;
    }
    child.stderr?.resume();
    child.on('close', (code) => {
      resolve(code == null ? 1 : code);
    });
  });
}

/**
 * True when the line should wake. No filter file → keep. Exit 0 → keep.
 * Non-zero exit or spawn failure → drop.
 */
export async function applyListenerFilter(
  listener: ListenerFilterTarget,
  eventLine: string,
  opts?: { runFilter?: RunListenerFilter },
): Promise<boolean> {
  const filterPath = listener.filterPath?.trim() || null;
  if (!filterPath) return true;
  const run = opts?.runFilter ?? runListenerFilterScript;
  try {
    const code = await run(filterPath, listener.repoPath, eventLine);
    return code === 0;
  } catch {
    return false;
  }
}
