import { randomUUID } from 'node:crypto';
import type { KillCount } from '../client/client-state.js';
import type { CloudHost } from './cloud-host.js';
import type { WorkspacePoolManager } from './host-pool.js';
import type { WorkspaceRow } from './machine-registry.js';
import type { ControlConnection } from './router.js';

/**
 * The kill a revoke or Lock owes a machine (docs/system/self-hosted-cloud.md §6.3).
 * It is recorded on the machine's row before it is sent and kept until the
 * workspace says it ran it, so a machine that is away gets it at its next hello.
 * A workspace that has not said so by the deadline has its machine stopped
 * through the platform, which ends its processes whether or not it can hear.
 */

export const KILL_DEADLINE_MS = 30_000;

export type KillDeps = {
  /** Stop a machine that did not answer; false when the platform says nothing of it runs. Absent without a pool. */
  stopUnanswered?: (workspaceId: string) => Promise<boolean>;
  killDeadlineMs?: number;
};

export class OwedKills {
  /** A workspace being watched, until it answers or its machine is stopped. */
  private readonly watching = new Map<string, NodeJS.Timeout>();
  /** By `secret@version`, since this host started. */
  private readonly stopped = new Map<string, number>();
  private closed = false;

  constructor(private readonly host: CloudHost, private readonly deps: KillDeps) {
    // A host that restarted still owes them.
    for (const row of host.machines.all()) if (row.killOwed) this.watch(row.workspaceId);
  }

  /** Records the kill, and sends it now when the machine is connected: true if it was sent. */
  owe(row: WorkspaceRow, reason: string, secrets: string[] = []): boolean {
    const owed = { id: randomUUID(), reason, secrets: [...new Set([...(row.killOwed?.secrets ?? []), ...secrets])] };
    this.host.machines.update(row.workspaceId, { killOwed: owed });
    const conn = row.machineId ? this.host.router.control(row.machineId) : null;
    conn?.send({ type: 'kill-launches', id: owed.id, reason });
    this.watch(row.workspaceId);
    return conn != null;
  }

  /** A revoked value: every launch that could hold it ends, and its machine is owed a kill. */
  revoked(items: { project: string; harness?: string; secret?: string }[]): void {
    for (const row of this.host.machines.all()) {
      const mine = items.filter((i) => (!i.project || i.project === row.project) && (!i.harness || !row.harness || i.harness === row.harness));
      if (!row.machineId || mine.length === 0) continue;
      this.host.router.bearers.endMachine(row.machineId, 'project keys revoked');
      if (this.owe(row, 'a key this project uses was revoked', mine.flatMap((i) => i.secret ?? []))) this.host.audit('launches-killed', { machine: row.machineId, workspace: row.workspaceId, reason: 'revoke' });
    }
  }

  send(conn: ControlConnection): void {
    const owed = this.host.machines.byWorkspace(conn.machine.workspaceId)?.killOwed;
    if (!owed) return;
    conn.send({ type: 'kill-launches', id: owed.id, reason: owed.reason });
    this.watch(conn.machine.workspaceId); // again, when an earlier deadline found the machine stopped
  }

  /** Only the latest kill counts: an answer to an earlier one leaves a later one owed. */
  ran(workspaceId: string, id: unknown): boolean {
    if (this.host.machines.byWorkspace(workspaceId)?.killOwed?.id !== id) return false;
    this.host.machines.update(workspaceId, { killOwed: null });
    this.forget(workspaceId);
    return true;
  }

  counts(): Record<string, KillCount> {
    const out: Record<string, KillCount> = {};
    const of = (secret: string) => (out[secret] ??= { waiting: 0, stopped: 0 });
    for (const [secret, n] of this.stopped) of(secret).stopped = n;
    for (const id of this.watching.keys()) for (const secret of this.host.machines.byWorkspace(id)?.killOwed?.secrets ?? []) of(secret).waiting++;
    return out;
  }

  close(): void {
    this.closed = true;
    for (const timer of this.watching.values()) clearTimeout(timer);
    this.watching.clear();
  }

  /** The deadline runs from the first kill not yet answered: a second revoke does not put it off. */
  private watch(workspaceId: string): void {
    if (this.closed || this.watching.has(workspaceId)) return;
    const timer = setTimeout(() => void this.expire(workspaceId).catch(() => {}), this.deps.killDeadlineMs ?? KILL_DEADLINE_MS);
    timer.unref?.();
    this.watching.set(workspaceId, timer);
  }

  private forget(workspaceId: string): void {
    clearTimeout(this.watching.get(workspaceId));
    this.watching.delete(workspaceId);
  }

  private async expire(workspaceId: string): Promise<void> {
    const owed = this.host.machines.byWorkspace(workspaceId)?.killOwed;
    const stop = this.deps.stopUnanswered;
    if (!owed || !stop) return this.forget(workspaceId);
    let stopped: boolean;
    try {
      stopped = await stop(workspaceId);
    } catch (err) {
      // Still owed and still running: try again after another deadline.
      this.forget(workspaceId);
      this.watch(workspaceId);
      this.host.audit('unanswered-stop-failed', { workspace: workspaceId, error: String((err as Error).message ?? err).slice(0, 120) });
      return;
    }
    const now = this.host.machines.byWorkspace(workspaceId)?.killOwed;
    this.forget(workspaceId);
    if (!stopped) return;
    for (const secret of new Set([...owed.secrets, ...(now?.secrets ?? [])])) this.stopped.set(secret, (this.stopped.get(secret) ?? 0) + 1);
    // Its processes ended with it: nothing is owed.
    this.host.machines.update(workspaceId, { killOwed: null });
    this.host.audit('unanswered-machine-stopped', { workspace: workspaceId, reason: owed.reason });
  }
}

/** The pool's half: the same stop as any other, for a machine the platform says still holds its processes. */
export async function stopUnanswered(pool: WorkspacePoolManager, workspaceId: string): Promise<boolean> {
  const row = pool.host.machines.byWorkspace(workspaceId);
  const machine = row?.machineId ? await pool.fly.getMachine(pool.config.app, row.machineId) : null;
  // A suspended machine keeps its memory; a stopped one (a warm or cold Sprite) has no processes left (§21.3,
  // measured), unless its control channel says otherwise.
  if (!machine || (!pool.host.router.control(row!.machineId!) && ['created', 'stopped', 'destroying', 'destroyed'].includes(machine.state))) return false;
  return pool.stop(workspaceId, 'did not answer a revoke or Lock');
}
