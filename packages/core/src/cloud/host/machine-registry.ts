import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MachineRecord } from './router.js';

/**
 * The cloud host's list of workspace machines (docs/system/self-hosted-cloud.md
 * §2.4, §7): the router binds every 8791 request through it. It holds only
 * non-secret facts and the **hash** of each machine token; the token itself
 * exists only in the Machines API `files` and on that machine.
 */

export type WorkspaceRow = MachineRecord & {
  tokenHash: string;
  repo: string;
  branch: string;
  title: string;
  volumeId: string | null;
  createdAt: number;
  /** The `opId` of the create, also a Fly label, so a retried create finds the machine (§18.3). */
  createOpId: string | null;
  state: 'creating' | 'stopped' | 'starting' | 'started' | 'stopping' | 'archived' | 'quarantined' | 'failed';
  /** Root's marker at the last boot of this volume (§7). */
  taintMarker: 'present' | 'absent' | 'unreadable' | null;
  lastActivity: number | null;
};

export class MachineRegistry {
  private rows: WorkspaceRow[];

  constructor(private readonly dir: string | null) {
    this.rows = dir && existsSync(this.file) ? (JSON.parse(readFileSync(this.file, 'utf8')) as WorkspaceRow[]) : [];
  }

  private get file(): string {
    return join(this.dir ?? '.', 'workspaces.json');
  }

  /** Set when the host stops: a stopped host writes nothing (host-store.ts `close`). */
  private closed = false;

  close(): void {
    this.closed = true;
  }

  private save(): void {
    if (!this.dir || this.closed) return;
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(this.rows)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  all(): WorkspaceRow[] {
    return this.rows.map((r) => ({ ...r }));
  }

  byTokenHash(tokenHash: string): WorkspaceRow | null {
    return this.rows.find((r) => r.tokenHash === tokenHash && r.state !== 'archived' && r.state !== 'quarantined') ?? null;
  }

  byWorkspace(workspaceId: string): WorkspaceRow | null {
    return this.rows.find((r) => r.workspaceId === workspaceId) ?? null;
  }

  byMachine(machineId: string): WorkspaceRow | null {
    return this.rows.find((r) => r.machineId === machineId) ?? null;
  }

  upsert(row: WorkspaceRow): void {
    const at = this.rows.findIndex((r) => r.workspaceId === row.workspaceId);
    if (at >= 0) this.rows[at] = row;
    else this.rows.push(row);
    this.save();
  }

  update(workspaceId: string, patch: Partial<WorkspaceRow>): WorkspaceRow | null {
    const at = this.rows.findIndex((r) => r.workspaceId === workspaceId);
    if (at < 0) return null;
    this.rows[at] = { ...this.rows[at]!, ...patch };
    this.save();
    return this.rows[at]!;
  }

  remove(workspaceId: string): void {
    this.rows = this.rows.filter((r) => r.workspaceId !== workspaceId);
    this.save();
  }
}
