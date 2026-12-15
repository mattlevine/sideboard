import { randomBytes } from 'node:crypto';
import { toB64url } from '../encoding.js';
import { ledgerFind } from '../host-ledger.js';
import type { FlyMachineState } from '../fly/fly-api.js';
import { isWorkspaceSize, LABELS, WORKSPACE_SIZES, type MachineEvent, type WorkspaceFlyApi, type WorkspaceSize } from '../fly/fly-workspaces.js';
import { buildAllowlist } from '../workspace/egress-policy.js';
import { isWorkspaceId, STACK_PROTOCOL, WORKSPACE_PATHS, type WorkspaceBoot } from '../workspace/wire.js';
import type { CloudHost } from './cloud-host.js';
import { raiseCard, resolveCard } from './host-journal-ops.js';
import type { HostWorkspaces, WorkspaceHooks } from './host-workspaces.js';
import { newMachineToken } from './launch-bearers.js';
import type { WorkspaceRow } from './machine-registry.js';

/**
 * `WorkspacePool` for Fly, and the cloud host's caps on it
 * (docs/system/self-hosted-cloud.md §2.4 T3, §7, §12). Every start and create
 * goes through one admission step that counts `started` and `starting`
 * machines plus **reservations** for admitted starts that have not reached
 * `started`. Admission and the reservation are one synchronous step, so
 * concurrent wakes cannot overshoot `max_running`; a start whose answer is
 * ambiguous keeps its reservation until a Machines API read shows the state.
 *
 * Metered time comes from each machine's state-transition events (the sum
 * of `started` intervals this month), never from samples; the tick only
 * triggers a recompute. When a machine's history is missing, no lease is
 * renewed until usage reconciles, so machines stop on their own (§2.4).
 * At 80% of `max_machine_hours` there is a Needs you row; at 100% every
 * running machine is stopped and nothing starts until the month turns.
 *
 * Preview (§1, §7): no snapshots, no suspend. Creates are idempotent through
 * the Fly label `sideboard-op` (§18.3).
 */

export type PoolLimits = { maxRunning: number; maxMachines: number; sizes: string[]; maxMachineHours: number; maxCreatesPerHour: number };

export type PoolConfig = {
  stack: string;
  app: string;
  region: string;
  /** `ghcr.io/…/sideboard-workspace@sha256:…` (T10). */
  image: string;
  size: WorkspaceSize;
  volumeGb: number;
  idleStopMs: number;
  /** How a workspace reaches this host: `<name>-host.internal` on Fly. */
  hostAddress: string;
  hostPort: number;
  egressAllow: string[];
  preview: boolean;
};

export type CreateSpec = { project: string; repo: string; branch: string; title: string; harness: 'claude' | 'codex' | 'command'; size?: string; pr?: number };

type Reservation = { machineId: string; workspaceId: string; at: number; unknown: boolean };

const HOUR = 60 * 60 * 1000;
const RUNNING: FlyMachineState[] = ['started', 'starting'];

function monthStart(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

/** The sum of `started` intervals from `since` to `now`, from Fly's events (any order). Null when the history cannot be trusted. */
export function startedMs(events: MachineEvent[], since: number, now: number): number | null {
  const sorted = [...events].sort((a, b) => a.timestamp - b.timestamp);
  let total = 0;
  let runningSince: number | null = null;
  for (const e of sorted) {
    if (!Number.isFinite(e.timestamp) || e.timestamp <= 0) return null;
    if (e.status === 'started') {
      if (runningSince === null) runningSince = e.timestamp;
    } else if (['stopped', 'suspended', 'destroyed', 'exited', 'failed'].includes(e.status)) {
      if (runningSince !== null) total += Math.max(0, e.timestamp - Math.max(runningSince, since));
      runningSince = null;
    }
  }
  if (runningSince !== null) total += Math.max(0, now - Math.max(runningSince, since));
  return total;
}

export class WorkspacePoolManager {
  private readonly reservations = new Map<string, Reservation>();
  private readonly states = new Map<string, FlyMachineState>();
  private readonly usageMs = new Map<string, number>();
  private unreconciled = new Set<string>();
  private budgetStopped: number | null = null;
  private warned80: number | null = null;
  private tick: NodeJS.Timeout | null = null;
  private readonly now: () => number;

  constructor(
    readonly host: CloudHost,
    readonly workspaces: HostWorkspaces,
    readonly fly: WorkspaceFlyApi,
    readonly config: PoolConfig,
    readonly limits: PoolLimits,
    readonly opts: { meterMs?: number; readyTimeoutMs?: number; startTimeoutS?: number; now?: () => number } = {},
  ) {
    this.now = opts.now ?? (() => host.now());
    workspaces.deps.wake = (id) => this.wake(id);
    workspaces.deps.stopAll = (reason) => this.stopAll(reason);
    workspaces.deps.mayRenewLease = (machineId) => this.mayRenewLease(machineId);
    workspaces.deps.recordTaintMetadata = (row) => this.recordTaintMetadata(row);
    workspaces.hostOps = (kind, op, ctx) => this.hostOp(kind, op, ctx);
  }

  start(): void {
    this.tick = setInterval(() => void this.meter().then(() => this.idleStop()), this.opts.meterMs ?? 60_000);
    this.tick.unref?.();
  }

  close(): void {
    if (this.tick) clearInterval(this.tick);
  }

  // ── Admission ────────────────────────────────────────────────────────────

  /** Machines counted against `max_running`: started, starting, and every reservation. */
  runningIds(): Set<string> {
    const ids = new Set<string>();
    for (const [id, s] of this.states) if (RUNNING.includes(s)) ids.add(id);
    for (const r of this.reservations.values()) ids.add(r.machineId);
    return ids;
  }

  private refuse(cap: string, data: Record<string, string | number | boolean | null>, title: string): { ok: false; reason: string } {
    this.host.audit('cap-refused', { cap, ...data });
    const askId = `cap-${cap}-${toB64url(randomBytes(6))}`;
    raiseCard(this.host, { askId, kind: 'notice', fields: { title, cap, ...data } });
    return { ok: false, reason: title };
  }

  /** One synchronous step: decide, and reserve. Nothing awaits between the count and the reservation. */
  private admitStart(row: WorkspaceRow): { ok: true } | { ok: false; reason: string } {
    const machineId = row.machineId!;
    if (this.host.locked) return { ok: false, reason: 'locked' };
    if (this.budgetStopped === monthStart(this.now())) return this.refuse('max_machine_hours', { workspace: row.workspaceId }, 'Monthly machine-hour budget reached');
    const running = this.runningIds();
    if (running.has(machineId)) return { ok: true };
    if (running.size >= this.limits.maxRunning) return this.refuse('max_running', { workspace: row.workspaceId, running: running.size, max: this.limits.maxRunning }, `${this.limits.maxRunning} cloud workspaces are already running`);
    this.reservations.set(machineId, { machineId, workspaceId: row.workspaceId, at: this.now(), unknown: false });
    this.host.audit('start-admitted', { workspace: row.workspaceId, machine: machineId, running: running.size + 1 });
    return { ok: true };
  }

  private admitCreate(size: string): { ok: true } | { ok: false; reason: string } {
    if (this.host.locked) return { ok: false, reason: 'locked' };
    if (!this.limits.sizes.includes(size) || !isWorkspaceSize(size)) return this.refuse('sizes', { size: size.slice(0, 40) }, `Size ${size} is not allowed (performance and GPU sizes never are)`);
    const live = this.host.machines.all().filter((r) => r.state !== 'archived' && r.state !== 'failed');
    if (live.length >= this.limits.maxMachines) return this.refuse('max_machines', { machines: live.length, max: this.limits.maxMachines }, `${this.limits.maxMachines} cloud workspaces exist already`);
    const hourAgo = this.now() - HOUR;
    const recent = ledgerFind(this.host.ledger, 'machine').filter((e) => e.data.op === 'create' && e.time > hourAgo).length;
    if (recent >= this.limits.maxCreatesPerHour) return this.refuse('max_creates_per_hour', { creates: recent, max: this.limits.maxCreatesPerHour }, `${this.limits.maxCreatesPerHour} cloud workspaces were created in the last hour`);
    if (this.budgetStopped === monthStart(this.now())) return this.refuse('max_machine_hours', {}, 'Monthly machine-hour budget reached');
    if (this.runningIds().size >= this.limits.maxRunning) return this.refuse('max_running', { running: this.runningIds().size, max: this.limits.maxRunning }, `${this.limits.maxRunning} cloud workspaces are already running`);
    return { ok: true };
  }

  private release(machineId: string): void {
    if (this.reservations.delete(machineId)) this.host.audit('reservation-released', { machine: machineId });
  }

  /** A Machines API read decides what an ambiguous start did (§2.4: unknown is treated as running). */
  async reconcile(): Promise<void> {
    for (const r of [...this.reservations.values()]) {
      const m = await this.fly.getMachine(this.config.app, r.machineId).catch(() => undefined);
      if (m === undefined) continue; // still unknown: the slot stays taken
      const state = m?.state ?? 'destroyed';
      this.states.set(r.machineId, state);
      if (state === 'starting') continue;
      this.release(r.machineId);
    }
  }

  // ── Wake and stop (§7) ───────────────────────────────────────────────────

  async wake(workspaceId: string): Promise<boolean> {
    const row = this.host.machines.byWorkspace(workspaceId);
    if (!row?.machineId || row.state === 'archived' || row.state === 'quarantined') return false;
    if (this.host.router.control(row.machineId) && this.states.get(row.machineId) !== 'stopped') return true;
    const admitted = this.admitStart(row);
    if (!admitted.ok) return false;
    try {
      await this.fly.startMachine(this.config.app, row.machineId);
      this.states.set(row.machineId, 'starting');
      await this.fly.waitMachine(this.config.app, row.machineId, 'started', this.opts.startTimeoutS ?? 60);
    } catch (err) {
      // Ambiguous: the reservation stays until a read shows the machine's state.
      const r = this.reservations.get(row.machineId);
      if (r) r.unknown = true;
      this.host.audit('start-unknown', { workspace: workspaceId, machine: row.machineId, error: (err as Error).message.slice(0, 120) });
      return false;
    }
    this.states.set(row.machineId, 'started');
    this.release(row.machineId);
    this.host.machines.update(workspaceId, { state: 'starting' });
    this.host.audit('machine-started', { workspace: workspaceId, machine: row.machineId });
    return this.workspaces.waitReady(workspaceId, this.opts.readyTimeoutMs ?? 60_000);
  }

  async stop(workspaceId: string, reason: string, mode: 'stop' | 'suspend' = 'stop'): Promise<boolean> {
    // §2.5 condition 3 and §7: never suspend in preview, and never a tainted volume.
    if (mode === 'suspend') {
      this.host.audit('suspend-refused', { workspace: workspaceId, reason: this.config.preview ? 'preview' : 'tainted' });
      return false;
    }
    const row = this.host.machines.byWorkspace(workspaceId);
    if (!row?.machineId) return false;
    const conn = this.host.router.control(row.machineId);
    conn?.send({ type: 'kill-launches', reason });
    conn?.close('stopping');
    await this.fly.stopMachine(this.config.app, row.machineId);
    this.states.set(row.machineId, 'stopped');
    this.release(row.machineId);
    this.host.machines.update(workspaceId, { state: 'stopped' });
    this.host.audit('machine-stopped', { workspace: workspaceId, machine: row.machineId, reason });
    return true;
  }

  /** Lock and the budget: every running machine, at once. Returns how many were stopped. */
  async stopAll(reason: string): Promise<number> {
    const machines = await this.fly.listMachines(this.config.app).catch(() => []);
    const running = machines.filter((m) => RUNNING.includes(m.state) && m.metadata[LABELS.stack] === this.config.stack);
    const stopped: string[] = [];
    await Promise.all(
      running.map(async (m) => {
        const row = this.host.machines.byMachine(m.id);
        try {
          if (row) await this.stop(row.workspaceId, reason);
          else await this.fly.stopMachine(this.config.app, m.id);
          stopped.push(m.id);
        } catch {
          // The lease stops it anyway within its length.
        }
      }),
    );
    this.host.audit('machines-stopped', { reason, machines: stopped });
    return stopped.length;
  }

  /** §7: after `idle_stop` with no turn running and nothing attached. A pending ask does not keep a machine running. */
  async idleStop(): Promise<void> {
    for (const row of this.host.machines.all()) {
      if (!row.machineId || row.state !== 'started') continue;
      const idle = this.workspaces.lastIdle.get(row.workspaceId);
      if (!idle || idle.turns > 0 || idle.scripts > 0 || idle.terminals > 0 || idle.clients > 0 || idle.idleSinceMs === null) continue;
      if (this.now() - idle.idleSinceMs < this.config.idleStopMs) continue;
      await this.stop(row.workspaceId, 'idle').catch(() => false);
      // Preview: no snapshot at idle stop (§7). From S4 an untainted volume may get one.
      await this.snapshotAtIdleStop(row).catch(() => {});
    }
  }

  /**
   * At most one on-demand snapshot per idle stop, only from S4 and only for an
   * untainted volume (§7). In preview this never snapshots.
   */
  async snapshotAtIdleStop(row: WorkspaceRow): Promise<boolean> {
    if (this.config.preview || !row.volumeId || !row.machineId) return false;
    const meta = await this.fly.getMetadata(this.config.app, row.machineId).catch(() => null);
    const tainted = meta === null ? null : meta[LABELS.tainted] === '1';
    if (!this.workspaces.eligibleForSnapshot(row, tainted)) return false;
    await this.fly.createSnapshot(this.config.app, row.volumeId);
    this.host.audit('snapshot-taken', { workspace: row.workspaceId, volume: row.volumeId });
    return true;
  }

  /** Restore is S4's, for untainted volumes; in preview recovery is re-cloning (§7, S2 check 13). */
  async restoreFromSnapshot(workspaceId: string): Promise<{ ok: false; reason: string }> {
    this.host.audit('restore-refused', { workspace: workspaceId, reason: this.config.preview ? 'preview: no snapshots exist; re-clone instead' : 'not built before S4' });
    return { ok: false, reason: 'Recovery in preview is re-cloning the pushed branch onto a new volume' };
  }

  // ── Taint metadata (§7) ──────────────────────────────────────────────────

  async recordTaintMetadata(row: WorkspaceRow): Promise<boolean> {
    if (!row.machineId) return false;
    try {
      await this.fly.setMetadata(this.config.app, row.machineId, LABELS.tainted, '1');
      const meta = await this.fly.getMetadata(this.config.app, row.machineId);
      return meta[LABELS.tainted] === '1';
    } catch {
      return false;
    }
  }

  // ── Metering, budget and leases (§2.4) ───────────────────────────────────

  mayRenewLease(machineId: string): boolean {
    if (this.host.locked) return false;
    if (this.budgetStopped === monthStart(this.now())) return false;
    if (this.unreconciled.size > 0) return false;
    return Boolean(machineId);
  }

  hoursThisMonth(): number {
    let ms = 0;
    for (const v of this.usageMs.values()) ms += v;
    return ms / HOUR;
  }

  /** Recompute from Fly's events, checkpoint in the ledger, and enforce the budget. */
  async meter(): Promise<void> {
    const now = this.now();
    const since = monthStart(now);
    const unreconciled = new Set<string>();
    for (const row of this.host.machines.all()) {
      if (!row.machineId || row.state === 'archived') continue;
      let events: MachineEvent[];
      try {
        events = await this.fly.machineEvents(this.config.app, row.machineId);
      } catch {
        unreconciled.add(row.machineId);
        continue;
      }
      const ms = startedMs(events, since, now);
      if (ms === null) {
        unreconciled.add(row.machineId);
        continue;
      }
      this.usageMs.set(row.machineId, ms);
      // Fly's newest event is the machine's state, unless an admitted start is still in flight.
      const latest = [...events].sort((a, b) => b.timestamp - a.timestamp)[0];
      if (latest && !this.reservations.has(row.machineId)) this.states.set(row.machineId, latest.status as FlyMachineState);
    }
    if (unreconciled.size > 0 && this.unreconciled.size === 0) this.host.audit('usage-unreconciled', { machines: [...unreconciled] });
    if (unreconciled.size === 0 && this.unreconciled.size > 0) this.host.audit('usage-reconciled', { minutes: Math.round(this.hoursThisMonth() * 60) });
    this.unreconciled = unreconciled;
    const hours = this.hoursThisMonth();
    this.host.appendLedger('usage', { month: since, ms: Math.round(hours * HOUR), at: now });
    if (hours >= this.limits.maxMachineHours * 0.8 && this.warned80 !== since && hours < this.limits.maxMachineHours) {
      this.warned80 = since;
      raiseCard(this.host, { askId: `budget-80-${since}`, kind: 'notice', fields: { title: `Cloud workspaces used ${Math.round(hours)} of ${this.limits.maxMachineHours} machine-hours this month` } });
      this.host.audit('budget-warning', { hours: Math.round(hours), max: Math.round(this.limits.maxMachineHours) });
    }
    if (hours >= this.limits.maxMachineHours && this.budgetStopped !== since) {
      this.budgetStopped = since;
      const before = [...this.runningIds()];
      const stopped = await this.stopAll('Monthly machine-hour budget reached');
      this.host.audit('budget-stop', { minutes: Math.round(hours * 60), maxMinutes: Math.round(this.limits.maxMachineHours * 60), machines: before, stopped });
      raiseCard(this.host, { askId: `budget-100-${since}`, kind: 'notice', fields: { title: 'Monthly machine-hour budget reached', machines: before } });
    }
    await this.reconcile();
  }

  /** The person raised the budget: stops are lifted. */
  setBudget(maxMachineHours: number): void {
    this.limits.maxMachineHours = maxMachineHours;
    if (this.hoursThisMonth() < maxMachineHours) {
      this.budgetStopped = null;
      resolveCard(this.host, `budget-100-${monthStart(this.now())}`, 'budget-raised');
    }
  }

  // ── Create (§7, §18.3) ───────────────────────────────────────────────────

  private hostOp(kind: string, op: { opId: string; payload: unknown }, _ctx: { at: number }): ReturnType<WorkspaceHooks['hostOp']> {
    if (kind === 'create') return this.create(op.opId, op.payload as CreateSpec);
    if (kind === 'wake') {
      const id = String((op.payload as { workspaceId?: unknown })?.workspaceId ?? '');
      return this.wake(id).then((ok) => ({ state: ok ? 'applied' : 'refused', outcome: ok ? { workspaceId: id } : { reason: 'the workspace did not wake' } }));
    }
    return Promise.resolve(null);
  }

  /** Find a machine an earlier attempt with this `opId` created (Fly label `sideboard-op`). */
  private async byOpLabel(opId: string) {
    const machines = await this.fly.listMachines(this.config.app);
    return machines.find((m) => m.metadata[LABELS.op] === opId && m.metadata[LABELS.stack] === this.config.stack) ?? null;
  }

  async create(opId: string, spec: CreateSpec): Promise<{ state: 'applied' | 'refused' | 'unknown'; outcome: Record<string, unknown> }> {
    if (!spec || typeof spec.project !== 'string' || !spec.project || typeof spec.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$|^$/.test(spec.repo)) {
      return { state: 'refused', outcome: { reason: 'malformed create' } };
    }
    // The shape takes a PR already; starting from one is S2c's fork (§20), with its own checks.
    if (spec.pr !== undefined) return { state: 'refused', outcome: { reason: 'Starting a cloud workspace from a PR comes with Fork to cloud (S2c). Use its branch.' } };
    // Idempotent at Fly: an earlier attempt that Fly carried out is found by its label, and recorded.
    const prior = await this.byOpLabel(opId).catch(() => null);
    if (prior) {
      const row = this.host.machines.byMachine(prior.id);
      if (row) return { state: 'applied', outcome: { workspaceId: row.workspaceId, machineId: prior.id, recovered: true } };
    }
    const size = spec.size ?? this.config.size;
    const admitted = this.admitCreate(size);
    if (!admitted.ok) return { state: 'refused', outcome: { reason: admitted.reason } };
    const workspaceId = prior?.metadata[LABELS.workspace] ?? `ws_${toB64url(randomBytes(9))}`;
    if (!isWorkspaceId(workspaceId)) return { state: 'refused', outcome: { reason: 'bad workspace id' } };
    const minted = newMachineToken();
    let row: WorkspaceRow = {
      machineId: prior?.id ?? '',
      workspaceId,
      project: spec.project,
      address: null,
      tokenHash: minted.tokenHash,
      repo: spec.repo,
      branch: spec.branch || 'main',
      title: (spec.title || spec.repo || 'Cloud workspace').slice(0, 200),
      volumeId: null,
      createdAt: this.now(),
      createOpId: opId,
      state: 'creating',
      taintMarker: null,
      lastActivity: null,
    };
    this.host.machines.upsert(row);
    this.host.appendLedger('machine', { op: 'create', workspace: workspaceId, opId });
    this.host.audit('create-admitted', { workspace: workspaceId, project: spec.project, size, opId });
    if (prior) {
      // Fly made it, this host lost the row (a restore): re-adopting it needs a new token through the person's login (§18.5).
      return { state: 'applied', outcome: { workspaceId, machineId: prior.id, recovered: true, needsToken: true } };
    }
    try {
      const volume = await this.fly.createWorkspaceVolume(this.config.app, { name: `ws_${workspaceId.slice(3, 20).replace(/-/g, '_')}`.toLowerCase(), region: this.config.region, sizeGb: this.config.volumeGb });
      row = this.host.machines.update(workspaceId, { volumeId: volume.id })!;
      const boot: WorkspaceBoot = {
        workspaceId,
        project: spec.project,
        repo: spec.repo,
        branch: row.branch,
        hostAddress: this.config.hostAddress,
        hostPort: this.config.hostPort,
        stackProtocol: STACK_PROTOCOL,
        egressAllow: buildAllowlist(spec.harness, this.config.egressAllow),
        harness: spec.harness,
      };
      const guest = WORKSPACE_SIZES[size as WorkspaceSize];
      const machine = await this.fly.createWorkspaceMachine(this.config.app, {
        name: `ws-${workspaceId.slice(3, 20)}`.toLowerCase(),
        region: this.config.region,
        image: this.config.image,
        guest: { cpuKind: 'shared', cpus: guest.cpus, memoryMb: guest.memoryMb },
        volumeId: volume.id,
        // The pin and the token go in `files` (§2.4); never a vault value (§6.3).
        files: [
          { guestPath: WORKSPACE_PATHS.hostKey, rawValue: `${this.host.identity.publicKey}\n` },
          { guestPath: WORKSPACE_PATHS.machineToken, rawValue: `${minted.token}\n` },
          { guestPath: WORKSPACE_PATHS.workspace, rawValue: JSON.stringify(boot) },
        ],
        metadata: { [LABELS.stack]: this.config.stack, [LABELS.role]: 'workspace', [LABELS.workspace]: workspaceId, [LABELS.op]: opId },
        env: { SIDEBOARD_PREVIEW: this.config.preview ? '1' : '0' },
      });
      this.states.set(machine.id, machine.state);
      this.host.machines.update(workspaceId, { machineId: machine.id, address: machine.privateIp ?? null, state: machine.state === 'started' ? 'starting' : 'stopped' });
      this.host.audit('machine-created', { workspace: workspaceId, machine: machine.id, volume: volume.id, opId });
      return { state: 'applied', outcome: { workspaceId, machineId: machine.id } };
    } catch (err) {
      // Ambiguous: Fly may have made it. No receipt; the retry with the same opId looks for the label first.
      const found = await this.byOpLabel(opId).catch(() => null);
      if (found) {
        this.host.machines.update(workspaceId, { machineId: found.id, state: 'starting' });
        this.host.audit('machine-created', { workspace: workspaceId, machine: found.id, opId, afterTimeout: true });
        return { state: 'applied', outcome: { workspaceId, machineId: found.id } };
      }
      this.host.machines.remove(workspaceId);
      this.host.audit('create-unknown', { workspace: workspaceId, opId, error: (err as Error).message.slice(0, 160) });
      return { state: 'unknown', outcome: { reason: 'Fly did not answer; retry to check' } };
    }
  }

  /**
   * Preview recovery (§7, S2 check 13): the machine or its volume is gone.
   * A new volume and machine re-clone the pushed branch; the old volume is
   * never snapshotted, so nothing else of it can come back.
   */
  async recreate(workspaceId: string): Promise<{ workspaceId: string; machineId: string } | null> {
    const row = this.host.machines.byWorkspace(workspaceId);
    if (!row) return null;
    if (row.machineId) await this.fly.destroyMachine(this.config.app, row.machineId).catch(() => {});
    if (row.volumeId) await this.fly.destroyVolume(this.config.app, row.volumeId).catch(() => {});
    this.host.machines.remove(workspaceId);
    this.host.audit('workspace-recreating', { workspace: workspaceId, oldMachine: row.machineId, oldVolume: row.volumeId });
    const done = await this.create(`re_${toB64url(randomBytes(16))}`.slice(0, 22), { project: row.project, repo: row.repo, branch: row.branch, title: row.title, harness: 'claude' });
    return done.state === 'applied' ? { workspaceId: String(done.outcome.workspaceId), machineId: String(done.outcome.machineId) } : null;
  }

  /** Archive's teardown, only after a device durably kept the chat record (§18.5, T12j). */
  async destroyWorkspace(workspaceId: string, reason: string): Promise<void> {
    const row = this.host.machines.byWorkspace(workspaceId);
    if (!row) return;
    if (row.machineId) await this.fly.destroyMachine(this.config.app, row.machineId);
    if (row.volumeId) await this.fly.destroyVolume(this.config.app, row.volumeId);
    this.host.machines.update(workspaceId, { state: 'archived' });
    this.host.audit('workspace-destroyed', { workspace: workspaceId, machine: row.machineId, volume: row.volumeId, reason });
  }
}
