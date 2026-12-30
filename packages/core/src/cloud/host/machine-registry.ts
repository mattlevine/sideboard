import type { AskedBy } from '../asked-by.js';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { Autonomy } from '../../types/thread.js';
import { join } from 'node:path';
import type { MachineRecord } from './router.js';
import { isWorkspaceId, type PromptAutomationRef, type WorkspaceKind } from '../workspace/wire.js';
import type { CloudHarnessId } from '../harnesses.js';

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
  /** What the machine was made from (on Sprites, the release template): it runs that release's code for as long as it lives. */
  image?: string;
  /** The mode resolved when the workspace was made; its recovery reuses it. */
  autonomy?: Autonomy;
  /** The harness its chats run (H0); a row from before it is read as unknown, never as Claude. */
  harness?: CloudHarnessId;
  /** Absent: a repository's workspace. */
  kind?: WorkspaceKind;
  /** A prompt automation runs here (cloud-automations-prompts.md). It is held to {@link takeoverLimits}. */
  promptAutomation?: PromptAutomationRef;
  /** Who asked for the workspace (§26.3); absent on one from before it was kept. */
  askedBy?: AskedBy;
  /** F11: for a Lead's workspace, `mac:<device>/<Lead chat>`: its chats report there. */
  lead?: string;
  state: 'creating' | 'stopped' | 'starting' | 'started' | 'stopping' | 'archived' | 'quarantined' | 'failed';
  /** Root's marker at the last boot of this volume (§7). */
  taintMarker: 'present' | 'absent' | 'unreadable' | null;
  /** Sprites only (§21.3): this boot's pinned key; `null` before the first rekey and after a stop. Absent on Machines. */
  bootKey?: string | null;
  lastActivity: number | null;
  /**
   * The cloud took this workspace over from a silent Mac (§25.3, F11): until it
   * is handed back, GitHub and MCP take only the short list the person allowed.
   */
  takenOver?: boolean;
  /**
   * Created from another device while the owner Mac was away (§25.3): the Mac
   * takes it back once, when it is heard again. Set by this host only.
   */
  forMac?: boolean;
  /** F11: the Mac workspace (hashed) a takeover made this for: the next takeover of it uses it again. */
  takenFrom?: string;
  /** F11: its work went back to the owner Mac (when): it takes nothing new, and may go when a slot is needed. */
  returned?: number;
  /** F11: kept for the person to finish what stopped there, a merge or rebase or both sides' commits (when). It takes sends; the next takeover of the same Mac workspace uses it again. */
  kept?: number;
  /** A revoke or Lock whose kill this machine has not said it ran (owed-kill.ts). */
  killOwed?: { id: string; reason: string; secrets: string[] } | null;
  /** S2d: archive requested; the hash of the chat record last served to a device (pool-archive.ts). */
  archiving?: { at: number; servedHash: string | null };
};

/**
 * GitHub and MCP take only the short list the person allowed: a workspace taken
 * over from a silent Mac (F11), and every prompt automation's run, which nobody
 * is watching either.
 */
export const takeoverLimits = (row: Pick<WorkspaceRow, 'takenOver' | 'promptAutomation'> | null | undefined): boolean =>
  row?.takenOver === true || Boolean(row?.promptAutomation);

export class MachineRegistry {
  private rows: WorkspaceRow[];
  /** Told of every change to a row's machine state or title (S2: the journal's host-side row entries). */
  onChange: ((row: WorkspaceRow, patch: Partial<WorkspaceRow>) => void) | null = null;

  constructor(private readonly dir: string | null) {
    // A row with an invalid workspace id (never minted; a hand-edited file) is not loaded, so it can never bind.
    this.rows = dir && existsSync(this.file) ? (JSON.parse(readFileSync(this.file, 'utf8')) as WorkspaceRow[]).filter((r) => isWorkspaceId(r.workspaceId)) : [];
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
    // Every workspace id is `ws_` and 8–40 base64url characters (wire.ts): the router binds and the journal keys by it.
    if (!isWorkspaceId(row.workspaceId)) throw new Error(`invalid workspace id: ${String(row.workspaceId).slice(0, 60)}`);
    const at = this.rows.findIndex((r) => r.workspaceId === row.workspaceId);
    if (at >= 0) this.rows[at] = row;
    else this.rows.push(row);
    this.save();
    if (at < 0) this.onChange?.(row, row);
  }

  update(workspaceId: string, patch: Partial<WorkspaceRow>): WorkspaceRow | null {
    const at = this.rows.findIndex((r) => r.workspaceId === workspaceId);
    if (at < 0) return null;
    const before = this.rows[at]!;
    this.rows[at] = { ...before, ...patch };
    this.save();
    if ((patch.state !== undefined && patch.state !== before.state) || (patch.title !== undefined && patch.title !== before.title)) this.onChange?.(this.rows[at]!, patch);
    return this.rows[at]!;
  }

  remove(workspaceId: string): void {
    this.rows = this.rows.filter((r) => r.workspaceId !== workspaceId);
    this.save();
  }
}
