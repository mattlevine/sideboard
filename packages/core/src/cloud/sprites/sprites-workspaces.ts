import { randomBytes } from 'node:crypto';
import type { FlyMachine, FlyMachineState, FlyVolume } from '../fly/fly-api.js';
import { LABELS, type FlySnapshot, type MachineEvent, type WorkspaceFlyApi, type WorkspaceMachineSpec } from '../fly/fly-workspaces.js';
import { WORKSPACE_PATHS } from '../workspace/wire.js';
import { parseRekey, REKEY_COMMAND, SPRITE_BOOT_DIR, type BootPin } from './boot-key.js';
import { rowCents, USAGE_STALE_MS, workspaceCents } from './cost.js';
import { workspacePolicy } from './egress.js';
import { deleteCheckpointsWhileRunning } from './lock-order.js';
import { automationWorkspaceName, templateName, workspacePrefix, workspaceSpriteName } from './naming.js';
import { isNotFound, type Sprite, type SpritesApi } from './sprites-api.js';
import type { SpritesMetaStore } from './sprites-meta.js';

/**
 * Workspaces as Sprites (docs/system/self-hosted-cloud.md §21.3), behind the
 * pool's compute seam (`WorkspaceFlyApi`), so admission, reservations, caps,
 * leases and idempotent creates stay one implementation for both providers.
 *
 * - **Create** forks the release template with the **fork token**, into
 *   `<stack>-ws-w-<proj8>-<id10>` (naming.ts): the name is derived from the
 *   create's `opId`, so a retry finds it. Every other call uses the **host
 *   token**, which cannot reach the template.
 * - **Boot files**: only non-secret ones (the host's pin, workspace.json) are
 *   written, to the Sprite's disk. The machine token in `files` is dropped:
 *   on Sprites the token is per boot, made inside (boot-key.ts).
 * - **Start** holds the Sprite awake, runs `sideboard-rekey` as root over
 *   exec and pins the result (`hooks.onBoot`). A rekey that fails pins
 *   nothing and stops the Sprite: the start fails closed.
 * - **Stop and destroy** forget the pin first (`hooks.onInvalidate`), then
 *   cold-stop: tmpfs, the boot key and every process end with it.
 * - **Metadata** lives on the host (sprites-meta.ts); restricted tokens cannot label Sprites.
 */

export { SPRITE_BOOT_DIR };
const DISK_PATH: Record<string, string> = {
  [WORKSPACE_PATHS.hostKey]: `${SPRITE_BOOT_DIR}/host.pub`,
  [WORKSPACE_PATHS.workspace]: `${SPRITE_BOOT_DIR}/workspace.json`,
};

export type SpritesHooks = {
  /** A fresh boot's key and token hash, read over exec: pin them for this boot only. */
  onBoot(sprite: string, workspaceId: string | null, pin: BootPin): void;
  /** Before any start, stop or destroy: forget the pin and end the machine's bearers. */
  onInvalidate(sprite: string, workspaceId: string | null, reason: string): void;
};

export type SpritesComputeOptions = {
  stack: string;
  release: string;
  /** The template's checkpoint, from `deploy` (§21.3). */
  templateCheckpoint: string;
  /** Host token: `<stack>-ws-w-` (naming.ts hostTokenSpec). */
  host: SpritesApi;
  /** Project templates (labeled for the project's connectors, §21.6), by project: its workspaces fork these instead. */
  projectTemplates?: Record<string, { name: string; checkpoint: string }>;
  /** Fork token: fork the template, create under `<stack>-ws-` (forkTokenSpec). */
  fork: SpritesApi;
  meta: SpritesMetaStore;
  hooks: SpritesHooks;
  /** The keep-awake hold each start and lease renewal asks for. */
  holdMs?: number;
  /** Usage token (`usage.read`): the dollar budget (§21.9). */
  usage?: SpritesApi;
  /**
   * Preview: every workspace is tainted (§7), so each stop first deletes its
   * checkpoints, one at a time, within `checkpointBudgetMs` (Lock's order, §21.3).
   */
  tainted?: (sprite: string) => boolean;
  checkpointBudgetMs?: number;
  now?: () => number;
  pollMs?: number;
};

export function flyStateOf(status: Sprite['status']): FlyMachineState {
  if (status === 'running') return 'started';
  if (status === 'suspended') return 'suspended';
  if (status === 'deleting') return 'destroying';
  return 'stopped';
}

export class SpritesWorkspaceApi implements WorkspaceFlyApi {
  readonly kind = 'sprites' as const;
  private readonly now: () => number;

  constructor(private readonly o: SpritesComputeOptions) {
    this.now = o.now ?? Date.now;
  }

  private ws(name: string): string | null {
    return this.o.meta.get(name)?.metadata[LABELS.workspace] ?? null;
  }

  get template(): string {
    return templateName(this.o.stack, this.o.release);
  }

  private owned(name: string): boolean {
    return name.startsWith(workspacePrefix(this.o.stack));
  }

  private machineOf(s: Sprite): FlyMachine & { privateIp?: string } {
    const metadata = { [LABELS.stack]: this.o.stack, [LABELS.role]: 'workspace', ...(this.o.meta.get(s.name)?.metadata ?? {}) };
    return { id: s.name, state: flyStateOf(s.status), image: this.template, region: 'iad', metadata };
  }

  // ── The Sprite's own disk stands in for a volume ─────────────────────────

  async createWorkspaceVolume(_app: string, input: { name: string; region: string; sizeGb: number }): Promise<FlyVolume> {
    const id = `disk_${randomBytes(8).toString('hex')}`;
    this.o.meta.addVolume(id, input.name, this.now());
    return { id, name: input.name, region: 'iad', sizeGb: input.sizeGb, autoBackupEnabled: false, snapshotRetention: 0 };
  }

  async listVolumes(): Promise<FlyVolume[]> {
    return this.o.meta.volumes().map((v) => ({ id: v.id, name: v.name, region: 'iad', sizeGb: 100, autoBackupEnabled: false, snapshotRetention: 0 }));
  }

  async destroyVolume(_app: string, volumeId: string): Promise<void> {
    this.o.meta.dropVolume(volumeId); // the disk goes with its Sprite
  }

  async listSnapshots(_app: string, volumeId: string): Promise<FlySnapshot[]> {
    const sprite = this.o.meta.volumeSprite(volumeId);
    if (!sprite) return [];
    return (await this.o.host.listCheckpoints(sprite)).map((c) => ({ id: c.id, createdAt: c.createdAt, retentionDays: null }));
  }

  async createSnapshot(_app: string, volumeId: string): Promise<void> {
    const sprite = this.o.meta.volumeSprite(volumeId);
    if (!sprite) throw new Error('no Sprite holds that disk');
    await this.o.host.createCheckpoint(sprite, 'idle stop');
  }

  // ── Workspaces ───────────────────────────────────────────────────────────

  async createWorkspaceMachine(_app: string, spec: WorkspaceMachineSpec): Promise<FlyMachine & { privateIp?: string }> {
    const project = spec.metadata[LABELS.project];
    const op = spec.metadata[LABELS.op];
    if (!project || !op) throw new Error('a Sprite workspace needs its project and create op');
    const name = spec.metadata[LABELS.promptAutomation] ? automationWorkspaceName(this.o.stack, op) : workspaceSpriteName(this.o.stack, project, op);
    const existing = await this.o.host.getSprite(name);
    const tpl = this.o.projectTemplates?.[project];
    if (!existing) await this.o.fork.forkSprite(tpl?.name ?? this.template, tpl?.checkpoint ?? this.o.templateCheckpoint, name);
    this.o.meta.put(name, spec.metadata, spec.volumeId);
    if (!existing) this.o.meta.event(name, { type: 'launch', status: 'created', timestamp: this.now() });
    await this.writeBootFiles(name, spec.files);
    // The outer egress layer, before the first start: the template it forked from is deny-all (§21.5).
    await this.o.host.setPolicy(name, workspacePolicy(spec.egressDomains));
    await this.startMachine('', name);
    const s = await this.o.host.getSprite(name);
    return this.machineOf(s ?? { ...(existing as Sprite), name, status: 'running' });
  }

  /** Non-secret boot files go to the Sprite's disk; the machine token is never written (boot-key.ts). */
  private async writeBootFiles(name: string, files: WorkspaceMachineSpec['files']): Promise<void> {
    for (const f of files) {
      if (f.guestPath === WORKSPACE_PATHS.machineToken) continue;
      const path = DISK_PATH[f.guestPath];
      if (!path) throw new Error(`no Sprites path for boot file ${f.guestPath}`);
      await this.o.host.writeFile(name, path, f.rawValue, '0644');
    }
  }

  async replaceMachineFiles(_app: string, id: string, files: WorkspaceMachineSpec['files']): Promise<void> {
    await this.writeBootFiles(id, files);
  }

  async listMachines(): Promise<FlyMachine[]> {
    return (await this.o.host.listSprites()).filter((s) => this.owned(s.name)).map((s) => this.machineOf(s));
  }

  async getMachine(_app: string, id: string): Promise<(FlyMachine & { privateIp?: string }) | null> {
    if (!this.owned(id)) return null;
    const s = await this.o.host.getSprite(id);
    return s ? this.machineOf(s) : null;
  }

  /** Hold, then rekey: the boot's key and token hash are pinned before anything may connect. */
  async startMachine(_app: string, id: string): Promise<void> {
    this.o.hooks.onInvalidate(id, this.ws(id), 'starting');
    await this.o.host.keepAwake(id, this.o.holdMs ?? 6 * 60_000);
    this.o.meta.event(id, { type: 'start', status: 'started', timestamp: this.now() });
    let pin: BootPin;
    try {
      const r = await this.o.host.exec(id, REKEY_COMMAND, { user: 'root', timeoutMs: 30_000 });
      if (r.exitCode !== 0) throw new Error(`rekey exited ${r.exitCode}`);
      pin = parseRekey(r.stdout, id);
    } catch (err) {
      await this.stopMachine('', id).catch(() => {});
      throw new Error(`the workspace did not rekey: ${(err as Error).message}`);
    }
    this.o.hooks.onBoot(id, this.ws(id), pin);
  }

  /**
   * The lease tick: renew the platform's hold with the lease (§21.9). Only for a
   * running Sprite: `keepAwake` starts a stopped one (measured), so a host that
   * thaws with a stale view must not restart a workspace that stopped itself
   * when its lease ran out (S2-27; review blocker 10).
   */
  async renewHold(_app: string, id: string, ms: number): Promise<void> {
    if ((await this.o.host.getSprite(id))?.status !== 'running') return;
    await this.o.host.keepAwake(id, ms);
  }

  async stopMachine(_app: string, id: string): Promise<void> {
    this.o.hooks.onInvalidate(id, this.ws(id), 'stop');
    await this.deleteCheckpointsWhileRunning(id);
    await this.o.host.stopSprite(id, { cold: true });
    this.o.meta.event(id, { type: 'exit', status: 'stopped', timestamp: this.now() });
  }

  /** Lock's order (lock-order.ts): bounded checkpoint deletes while running, then the cold stop. */
  private async deleteCheckpointsWhileRunning(id: string): Promise<void> {
    if (!(this.o.tainted?.(id) ?? true)) return;
    await deleteCheckpointsWhileRunning(this.o.host, id, this.o.checkpointBudgetMs ?? 15_000);
  }

  /** Each Sprite's part of the last reading of this stack's spend. */
  private spent = new Map<string, number>();

  /** This stack's spend this month, from the usage token; stale or missing usage throws (the meter then renews no lease). */
  async monthCents(_app: string, sinceMs: number): Promise<number> {
    if (!this.o.usage) throw new Error('no usage token');
    const rows = await this.o.usage.usage(new Date(sinceMs).toISOString());
    const running = (await this.o.host.listSprites()).filter((s) => this.owned(s.name) && s.status === 'running');
    for (const s of running) {
      // A Sprite started (or made) within the window has no fresh row yet (platform lag): its unrecorded spend is at
      // most that window's, so it does not fail the reading. Failing it held a budget stop back past §21.13's minute.
      if (this.now() - Math.max(s.lastStartAt ?? 0, s.createdAt ?? 0) < USAGE_STALE_MS) continue;
      const row = rows.find((r) => r.sprite === s.name);
      if (!row?.lastRecordedAt || this.now() - row.lastRecordedAt > USAGE_STALE_MS) throw new Error(`usage for ${s.name} is stale`);
    }
    this.spent = new Map(rows.map((r) => [r.sprite, rowCents(r)]));
    return workspaceCents(rows, this.o.stack);
  }

  machineCents(id: string): number {
    return this.spent.get(id) ?? 0;
  }

  async destroyMachine(_app: string, id: string): Promise<void> {
    this.o.hooks.onInvalidate(id, this.ws(id), 'destroy');
    await this.o.host.destroySprite(id).catch((err) => {
      if (!isNotFound(err)) throw err;
    });
    this.o.meta.drop(id);
  }

  async waitMachine(_app: string, id: string, state: FlyMachineState, timeoutSeconds: number): Promise<void> {
    const deadline = this.now() + timeoutSeconds * 1000;
    for (;;) {
      const s = await this.o.host.getSprite(id);
      const st = s ? flyStateOf(s.status) : 'destroyed';
      if (st === state || (state === 'stopped' && (st === 'suspended' || st === 'destroyed'))) return;
      if (this.now() >= deadline) throw new Error(`Sprite ${id} did not reach ${state}`);
      await new Promise((r) => setTimeout(r, this.o.pollMs ?? 250));
    }
  }

  /**
   * The transitions this host made, reconciled with the Sprite's own record
   * (a start it did not make, a stop it did not see). Newest first, like Fly's.
   */
  async machineEvents(_app: string, id: string, limit: number): Promise<MachineEvent[]> {
    const s = await this.o.host.getSprite(id);
    const known = this.o.meta.get(id)?.events ?? [];
    const lastStart = [...known].reverse().find((e) => e.status === 'started');
    if (s?.lastStartAt && (!lastStart || s.lastStartAt > lastStart.timestamp)) this.o.meta.event(id, { type: 'start', status: 'started', timestamp: s.lastStartAt });
    const events = this.o.meta.get(id)?.events ?? [];
    const last = events.at(-1);
    if (s && s.status !== 'running' && last?.status === 'started') this.o.meta.event(id, { type: 'exit', status: 'stopped', timestamp: Math.max(last.timestamp, s.lastRunningAt ?? this.now()) });
    return [...(this.o.meta.get(id)?.events ?? [])].reverse().slice(0, limit);
  }

  async setMetadata(_app: string, id: string, key: string, value: string): Promise<void> {
    this.o.meta.setKey(id, key, value);
  }

  async getMetadata(_app: string, id: string): Promise<Record<string, string>> {
    const m = this.o.meta.get(id);
    if (!m) throw new Error('no metadata for that Sprite on this host');
    return { ...m.metadata };
  }
}
