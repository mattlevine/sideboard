import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { RecoveryResult } from '../host/pool-adopt.js';
import { readMacCloudState, updateMacCloudState } from '../mac-state.js';

/**
 * Where a `deploy --recover` is (docs/system/self-hosted-cloud.md §18.5):
 * `recovery/<old device id>.progress.json` next to the bundle, which is never
 * rewritten. This Mac's state points at it (`stack.recovery.progress`) from
 * step 3 on, so a re-run, or `--recover --adopt` after an approval timeout,
 * resumes from the last finished step with the original evidence.
 */

export type RecoveryProgress = {
  v: 1;
  path: string;
  deviceId: string;
  oldKey: string;
  bundle: string;
  bundleHash: string;
  result: RecoveryResult;
  steps: { preserved: number; fenced?: number; deployed?: number; adopted?: number };
  adoption?: { adopted: string[]; quarantined: string[]; byHand: string[] };
};

export const progressPathFor = (bundlePath: string) => bundlePath.replace(/\.json$/, '.progress.json');

export function saveProgress(p: RecoveryProgress): void {
  const tmp = `${p.path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(p, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, p.path);
}

export function pointAt(dir: string | undefined, p: RecoveryProgress): void {
  updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), recovery: { progress: p.path } } }), dir);
}

/** The recovery this Mac has in progress, if any (a finished one is not resumed). */
export function activeRecovery(dir: string | undefined): RecoveryProgress | null {
  const pointer = (readMacCloudState(dir).stack?.recovery as { progress?: string } | undefined)?.progress;
  if (!pointer || !existsSync(pointer)) return null;
  const p = JSON.parse(readFileSync(pointer, 'utf8')) as RecoveryProgress;
  return p.steps.adopted ? null : p;
}

/** The last recovery this Mac ran, finished or not (for adopting a machine by hand afterwards). */
export function lastRecovery(dir: string | undefined): RecoveryProgress | null {
  const pointer = (readMacCloudState(dir).stack?.recovery as { progress?: string } | undefined)?.progress;
  return pointer && existsSync(pointer) ? (JSON.parse(readFileSync(pointer, 'utf8')) as RecoveryProgress) : null;
}
