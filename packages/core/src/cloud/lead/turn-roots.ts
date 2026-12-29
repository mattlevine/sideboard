import type { Thread } from '../../types/thread.js';
import { fenceKey } from './fence-file.js';
import type { Paused } from './fence.js';
import type { ProcRef } from './process-tree.js';

/** The process of each running chat's turn: where the watchdog finds what to pause. */
export class TurnRoots {
  private readonly roots = new Map<string, ProcRef & { path: string }>();

  of(key: string): ProcRef[] {
    return [...this.roots.values()].filter((r) => fenceKey(r.path) === key).map(({ pid, started }) => ({ pid, started }));
  }

  /** `end`: a turn that stopped while its checkout was paused, whose commands in other process groups would stay frozen forever. */
  track(threads: Thread[], paused: Record<string, Paused>, end: (root: ProcRef) => void): void {
    for (const t of threads) {
      const known = this.roots.get(t.id);
      if (t.status === 'running' && t.agentPid && t.worktreePath) {
        this.roots.set(t.id, { pid: t.agentPid, started: t.agentPidStartedAt ?? null, path: t.worktreePath });
      } else if (known) {
        if (paused[fenceKey(known.path)]) end({ pid: known.pid, started: known.started });
        this.roots.delete(t.id);
      }
    }
  }
}
