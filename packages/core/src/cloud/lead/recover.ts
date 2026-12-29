import { rmSync } from 'node:fs';
import { kill, type ProcessOps, type ProcRef } from './process-tree.js';
import { pausedNow, pausedPath, readFence, updateFence } from './fence-file.js';

/**
 * Ends what a watchdog that is gone left paused, with whatever else is named,
 * and only then its records. No later watchdog reads them, so one left behind
 * would hold and show its checkout as paused for good.
 */
export function endPaused(ops: ProcessOps, dir: string, also: ProcRef[] = []): void {
  const refs = [...Object.values(pausedNow(dir)).flatMap((p) => p.procs), ...also];
  if (refs.length) kill(ops, refs, new Set([process.pid]));
  rmSync(pausedPath(dir), { force: true });
}

/**
 * After a quit or a crash (docs/system/self-hosted-cloud.md §25.3, F11): the old
 * watchdog and whatever it paused are ended (their output had nowhere to go),
 * and every workspace that was fenced waits for the host to say who leads it.
 */
export function recoverFence(ops: ProcessOps, dir: string, hasHost: boolean): void {
  const file = readFence(dir);
  if (file.app && alive(ops, file.app)) return; // another Sideboard runs, or this one already does
  if (file.watchdog) kill(ops, [file.watchdog]);
  endPaused(ops, dir, Object.values(file.workspaces).flatMap((w) => (w.state === 'armed' ? w.roots.filter((r) => r.started !== null) : [])));
  updateFence((f) => {
    f.watchdog = null;
    for (const [key, entry] of Object.entries(f.workspaces)) {
      if (!hasHost) delete f.workspaces[key];
      else if (entry.state === 'armed') Object.assign(entry, { state: 'unconfirmed', roots: [] });
    }
  }, dir);
}

function alive(ops: ProcessOps, ref: ProcRef): boolean {
  return ops.list().some((p) => p.pid === ref.pid && (ref.started === null || p.started === ref.started));
}
