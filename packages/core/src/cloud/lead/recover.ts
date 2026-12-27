import { kill, type ProcessOps, type ProcRef } from './process-tree.js';
import { pausedNow, readFence, updateFence } from './fence-file.js';

/**
 * After a quit or a crash (docs/system/self-hosted-cloud.md §25.3, F11): the old
 * watchdog and whatever it paused are ended (their output had nowhere to go),
 * and every workspace that was fenced waits for the host to say who leads it.
 */
export function recoverFence(ops: ProcessOps, dir: string, hasHost: boolean): void {
  const file = readFence(dir);
  if (file.app && alive(ops, file.app)) return; // another Sideboard runs, or this one already does
  if (file.watchdog) kill(ops, [file.watchdog]);
  const orphans = [
    ...Object.values(pausedNow(dir)).flatMap((p) => p.procs),
    ...Object.values(file.workspaces).flatMap((w) => (w.state === 'armed' ? w.roots.filter((r) => r.started !== null) : [])),
  ];
  if (orphans.length) kill(ops, orphans, new Set([process.pid]));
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
