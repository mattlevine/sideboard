import { askedCreate, type AskedBy } from '../asked-by.js';
import type { CloudHarnessId } from '../harnesses.js';
import { ledgerFind } from '../host-ledger.js';
import type { Autonomy } from '../../types/thread.js';
import type { FlyMachineState } from '../fly/fly-api.js';
import { FlyHttpError } from '../fly/fly-http.js';
import { FLY_EVENTS_LIMIT, isWorkspaceSize, LABELS, type MachineEvent, type WorkspaceFlyApi, type WorkspaceSize } from '../fly/fly-workspaces.js';
import type { CloudHost } from './cloud-host.js';
import { attachTakeover } from './host-takeover.js';
import { createOnce, UNKNOWN_PROJECT, withProject, type CreateResult, type KeptMode } from './pool-create.js';
import { wakeOf } from './pool-start.js';
import { adoptMachines, type AdoptList } from './pool-adopt.js';
import { acknowledgeArchive, destroyWorkspaceOf, recreateWorkspaceOf, requestArchive, serveArchive } from './pool-archive.js';
import { isStopEvent, lastIndex, MachineStates, meteredMs, orderEvents, PoolStateFile, rolledUpMonths, startedMs, usageCheckpoints, type PersistedReservation } from './pool-meter.js';
import { raiseCard } from './host-journal-ops.js';
import { closeCapNotices, closeLastMonthNotices, liftBudgetIfUnder, meterCost, raiseCapNotice } from './pool-cost.js';
import type { HostWorkspaces, WorkspaceHooks } from './host-workspaces.js';
import { stopUnanswered } from './owed-kill.js';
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

/** `maxMonthlyCents`: the dollar budget, for a compute that prices its own usage (Sprites, §21.9; pool-cost.ts). */
export type PoolLimits = { maxRunning: number; maxMachines: number; sizes: string[]; maxMachineHours: number; maxCreatesPerHour: number; maxMonthlyCents?: number };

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
  preview: boolean;
  /** Sprites (§21.3): rows bind to a per-boot key pinned over exec instead of a token in `files` and an address. */
  channelKeys?: boolean;
  connectors?: Record<string, string[]>; // Sprites (§21.6): per project, the gateway pairs `sbgw` may forward
};

export type CreateSpec = { project: string; projectId?: string; repo: string; branch: string; title: string; harness: CloudHarnessId | 'command'; size?: string; pr?: number; autonomy?: Autonomy; askedBy?: AskedBy; /** F11: the cloud took it from a silent Mac. */ takenOver?: boolean };

/** `key` is the machine id for a start, `create:<opId>` for a create (no machine yet). */
type Reservation = PersistedReservation;

const HOUR = 60 * 60 * 1000;
const RUNNING: FlyMachineState[] = ['started', 'starting'];

export function monthStart(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

export { startedMs };
export class WorkspacePoolManager {
  readonly reservations = new Map<string, Reservation>();
  readonly states = new MachineStates();
  /** Bumped by `stopAll` (Lock, the budget), and per project by a revoke: a wake begun before either does not start (pool-start.ts). */
  stopEpoch = 0;
  readonly revokes = new Map<string, number>();
  private readonly usageMs = new Map<string, number>();
  private unreconciled = new Set<string>();
  budgetStopped: number | null = null;
  centsThisMonth = 0;
  costWarned: number | null = null;
  private warned80: number | null = null;
  private tick: NodeJS.Timeout | null = null;
  /** False until a Fly read and a metering pass have reconciled this pool after its start (§2.4): nothing is admitted, no lease renewed. */
  ready = false;
  private readonly stateFile: PoolStateFile;
  private readonly inflightCreates = new Map<string, Promise<CreateResult>>();
  readonly now: () => number;

  constructor(
    readonly host: CloudHost,
    readonly workspaces: HostWorkspaces,
    readonly fly: WorkspaceFlyApi,
    readonly config: PoolConfig,
    readonly limits: PoolLimits,
    readonly opts: { /** Tests: the harnesses that may be created; the shipped ones when unset. */ enabledHarnesses?: ReadonlySet<CloudHarnessId>; meterMs?: number; readyTimeoutMs?: number; startTimeoutS?: number; now?: () => number; adopt?: AdoptList | null } = {},
  ) {
    this.now = opts.now ?? (() => host.now());
    this.stateFile = new PoolStateFile(host.store.dir);
    const saved = this.stateFile.read();
    this.budgetStopped = saved.budgetStopped;
    this.warned80 = saved.warned80;
    // Unknown until a read says otherwise: a slot admitted before the restart stays taken.
    for (const r of saved.reservations) this.reservations.set(r.key, { ...r, unknown: true });
    workspaces.deps.wake = (id) => this.wake(id);
    workspaces.deps.stopAll = (reason) => this.stopAll(reason);
    workspaces.deps.stopUnanswered = (id) => stopUnanswered(this, id);
    workspaces.deps.revoked = (projects) => projects.forEach((p) => this.revokes.set(p, (this.revokes.get(p) ?? 0) + 1));
    workspaces.deps.mayRenewLease = (machineId) => this.mayRenewLease(machineId);
    workspaces.deps.recordTaintMetadata = (row) => this.recordTaintMetadata(row);
    workspaces.hostOps = (kind, op, ctx) => this.hostOp(kind, op, ctx);
    attachTakeover(this, workspaces);
    workspaces.deps.serveArchive = (id, offset) => serveArchive(this, id, offset);
    workspaces.deps.admitting = () => this.ready; // held pool: nothing but Stop reaches a machine (forward-gate.ts)
    // Sprites: the platform's hold lasts as long as the lease, so a host that stops renewing lets the Sprite sleep (§21.9).
    if (fly.renewHold) {
      workspaces.deps.leaseIssued = (machineId, until) =>
        void fly.renewHold!(config.app, machineId, Math.max(0, until - this.now()) + 30_000).catch((err: unknown) => host.audit('hold-renew-failed', { machine: machineId, error: String((err as Error).message ?? err).slice(0, 120) }));
    }
  }

  start(): void {
    void this.init();
    this.tick = setInterval(() => void (this.ready ? this.meter().then(() => this.idleStop()) : this.init()), this.opts.meterMs ?? 60_000);
    this.tick.unref?.();
  }

  /** Reconcile with Fly before admitting anything or renewing a lease: machine states, kept reservations, then usage and the budget. */
  async init(): Promise<boolean> {
    try {
      if ((await adoptMachines(this, this.opts.adopt ?? null)) === 'pending') return false; // §18.5 step 6: closed until adoption ends
      const machines = await this.fly.listMachines(this.config.app);
      for (const m of machines) if (m.metadata[LABELS.stack] === this.config.stack) this.states.set(m.id, m.state);
      await this.reconcile();
      await this.meter();
    } catch (err) {
      this.host.audit('pool-not-ready', { error: (err as Error).message.slice(0, 160) });
      return false;
    }
    if (!this.ready) this.host.audit('pool-ready', { running: this.runningIds().size, reservations: this.reservations.size });
    this.ready = true;
    return true;
  }

  persist(): void {
    this.stateFile.write({ v: 1, reservations: [...this.reservations.values()], budgetStopped: this.budgetStopped, warned80: this.warned80 });
  }

  readonly noteState = (machineId: string, state: FlyMachineState): void => void this.states.set(machineId, state);

  /** Destroy a machine; once Fly confirms it is gone (or was), it leaves `max_running`. A failed destroy stays counted: it may still run. */
  async destroyMachine(machineId: string): Promise<void> {
    await this.fly.destroyMachine(this.config.app, machineId).catch((err: unknown) => {
      if (!(err instanceof FlyHttpError && err.status === 404)) throw err;
    });
    this.states.destroyed(machineId);
    this.release(machineId);
  }

  close(): void {
    if (this.tick) clearInterval(this.tick);
    this.stateFile.closed = true;
  }

  // ── Admission ────────────────────────────────────────────────────────────

  /** Machines counted against `max_running`: started, starting, and every reservation. */
  runningIds(): Set<string> {
    const ids = new Set<string>();
    for (const [id, s] of this.states) if (RUNNING.includes(s)) ids.add(id);
    for (const r of this.reservations.values()) ids.add(r.key);
    return ids;
  }

  private refuse(cap: string, data: Record<string, string | number | boolean | null>, title: string): { ok: false; reason: string } {
    this.host.audit('cap-refused', { cap, ...data });
    raiseCapNotice(this.host, cap, title, data); // one open notice per cap, closed when the cap next admits (pool-cost.ts)
    return { ok: false, reason: title };
  }

  /** One synchronous step: decide, and reserve. Nothing awaits between the count and the reservation. */
  admitStart(row: WorkspaceRow): { ok: true } | { ok: false; reason: string } {
    const machineId = row.machineId!;
    if (this.host.locked) return { ok: false, reason: 'locked' };
    if (!this.ready) return { ok: false, reason: 'your cloud host is reconciling with Fly; try again in a moment' };
    if (this.budgetStopped === monthStart(this.now())) return this.refuse('max_machine_hours', { workspace: row.workspaceId }, 'Monthly machine-hour budget reached');
    const running = this.runningIds();
    if (running.has(machineId)) return { ok: true };
    if (running.size >= this.limits.maxRunning) return this.refuse('max_running', { workspace: row.workspaceId, running: running.size, max: this.limits.maxRunning }, `${this.limits.maxRunning} cloud workspaces are already running`);
    this.reservations.set(machineId, { key: machineId, machineId, workspaceId: row.workspaceId, opId: null, at: this.now(), unknown: false });
    this.persist();
    this.host.audit('start-admitted', { workspace: row.workspaceId, machine: machineId, running: running.size + 1 });
    closeCapNotices(this.host, ['max_machine_hours', 'max_running']);
    return { ok: true };
  }

  /** One synchronous step, like a start: decide, and reserve the new machine's slot under `key` before any Fly call. */
  admitCreate(size: string, key: string, opId: string, workspaceId: string | null): { ok: true } | { ok: false; reason: string } {
    if (this.host.locked) return { ok: false, reason: 'locked' };
    if (!this.ready) return { ok: false, reason: 'your cloud host is reconciling with Fly; try again in a moment' };
    if (!this.limits.sizes.includes(size) || !isWorkspaceSize(size)) return this.refuse('sizes', { size: size.slice(0, 40) }, `Size ${size} is not allowed (performance and GPU sizes never are)`);
    const live = this.host.machines.all().filter((r) => r.state !== 'archived' && r.state !== 'failed' && r.workspaceId !== workspaceId);
    if (live.length >= this.limits.maxMachines) return this.refuse('max_machines', { machines: live.length, max: this.limits.maxMachines }, `${this.limits.maxMachines} cloud workspaces exist already`);
    const hourAgo = this.now() - HOUR;
    const recent = ledgerFind(this.host.ledger, 'machine').filter((e) => e.data.op === 'create' && e.time > hourAgo).length;
    if (recent >= this.limits.maxCreatesPerHour) return this.refuse('max_creates_per_hour', { creates: recent, max: this.limits.maxCreatesPerHour }, `${this.limits.maxCreatesPerHour} cloud workspaces were created in the last hour`);
    if (this.budgetStopped === monthStart(this.now())) return this.refuse('max_machine_hours', {}, 'Monthly machine-hour budget reached');
    const running = this.runningIds();
    if (!running.has(key) && running.size >= this.limits.maxRunning) return this.refuse('max_running', { running: running.size, max: this.limits.maxRunning }, `${this.limits.maxRunning} cloud workspaces are already running`);
    this.reservations.set(key, { key, machineId: null, workspaceId: workspaceId ?? '', opId, at: this.now(), unknown: false });
    this.persist();
    closeCapNotices(this.host, ['sizes', 'max_machines', 'max_creates_per_hour', 'max_machine_hours', 'max_running']);
    return { ok: true };
  }

  private release(key: string): void {
    if (this.reservations.delete(key)) {
      this.persist();
      this.host.audit('reservation-released', { machine: key });
    }
  }

  releaseReservation(key: string): void {
    this.release(key);
  }

  markReservationUnknown(key: string): void {
    const r = this.reservations.get(key);
    if (r) {
      r.unknown = true;
      this.persist();
    }
  }

  /** A Machines API read decides what an ambiguous start did (§2.4: unknown is treated as running). */
  async reconcile(): Promise<void> {
    for (const r of [...this.reservations.values()]) {
      if (!r.unknown) continue; // in flight in this process: its own call releases it
      if (r.opId && !r.machineId) {
        // A create: Fly's label says whether it made the machine.
        const found = await this.byOpLabel(r.opId).catch(() => undefined);
        if (found === undefined) continue;
        if (found) this.states.set(found.id, found.state);
        this.release(r.key);
        continue;
      }
      const m = await this.fly.getMachine(this.config.app, r.machineId!).catch(() => undefined);
      if (m === undefined) continue; // still unknown: the slot stays taken
      const state = m?.state ?? 'destroyed';
      this.states.set(r.machineId!, state);
      if (state === 'starting') continue;
      this.release(r.key);
    }
  }

  // ── Wake and stop (§7) ───────────────────────────────────────────────────

  /** Start a stopped machine (pool-start.ts): admitted, gated again before every start, and stopped again if Lock raced it. */
  wake(workspaceId: string): Promise<boolean> {
    return wakeOf(this, workspaceId);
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
    this.stopEpoch++; // before the list: a wake waiting now never starts, and one that raced in stops itself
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
      // A report can be stale (work admitted since); the workspace confirms before anything stops.
      if (!(await this.workspaces.confirmIdle(row.workspaceId))) {
        this.workspaces.lastIdle.delete(row.workspaceId);
        continue;
      }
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
    if (this.host.locked || !this.ready) return false;
    // In hold the host has not been attested since it booted; leases wait like everything else (§2.7).
    if (this.host.hostState !== 'serving') return false;
    if (this.budgetStopped === monthStart(this.now())) return false;
    if (this.unreconciled.size > 0) return false;
    return Boolean(machineId);
  }

  hoursThisMonth(): number {
    let ms = 0;
    for (const v of this.usageMs.values()) ms += v;
    return ms / HOUR;
  }

  /**
   * Recompute from Fly's events, check each history reaches its durable
   * checkpoint, checkpoint finished runs in the ledger (pool-meter.ts), and
   * enforce the budget. Appends nothing when nothing finished.
   */
  async meter(): Promise<void> {
    const now = this.now();
    const since = monthStart(now);
    closeLastMonthNotices(this.host, since);
    const unreconciled = new Set<string>();
    const checkpoints = usageCheckpoints(this.host.ledger);
    for (const row of this.host.machines.all()) {
      if (!row.machineId) continue;
      const cp = checkpoints.get(row.machineId);
      if (row.state === 'archived') {
        // Destroyed: its events are gone with it; its last checkpoint holds its time.
        this.usageMs.set(row.machineId, cp && cp.month === since ? cp.ms : 0);
        continue;
      }
      let events: MachineEvent[];
      try {
        events = await this.fly.machineEvents(this.config.app, row.machineId, FLY_EVENTS_LIMIT);
      } catch {
        unreconciled.add(row.machineId);
        continue;
      }
      const ms = meteredMs(events, cp, since, now);
      if (ms === null) {
        unreconciled.add(row.machineId);
        continue;
      }
      this.usageMs.set(row.machineId, ms);
      // Fly's newest event is the machine's state, unless an admitted start is still in flight.
      const ordered = orderEvents(events);
      const latest = ordered.at(-1);
      if (latest && !this.reservations.has(row.machineId)) this.states.set(row.machineId, latest.status as FlyMachineState);
      // One checkpoint per finished run: its last stop, and the month's started time up to it.
      const lastStop = ordered[lastIndex(ordered, isStopEvent)];
      if (lastStop && (!cp || lastStop.timestamp > cp.at)) {
        const month = monthStart(lastStop.timestamp);
        this.host.appendLedger('usage', { m: row.machineId, at: lastStop.timestamp, ms: Math.round(meteredMs(events, cp, month, lastStop.timestamp) ?? 0), month });
      }
    }
    // The month turned: one roll-up of the month before, from its checkpoints.
    const prev = monthStart(since - 1);
    if (!rolledUpMonths(this.host.ledger).has(prev)) {
      const total = [...usageCheckpoints(this.host.ledger).values()].filter((c) => c.month === prev).reduce((a, c) => a + c.ms, 0);
      if (total > 0) this.host.appendLedger('usage', { rollup: prev, ms: Math.round(total) });
    }
    const costRead = await meterCost(this, since); // Sprites: dollars from /v1/usage, or no lease (pool-cost.ts)
    if (!costRead) unreconciled.add('spend');
    if (unreconciled.size > 0 && this.unreconciled.size === 0) this.host.audit('usage-unreconciled', { machines: [...unreconciled] });
    if (unreconciled.size === 0 && this.unreconciled.size > 0) this.host.audit('usage-reconciled', { minutes: Math.round(this.hoursThisMonth() * 60) });
    this.unreconciled = unreconciled;
    const hours = this.hoursThisMonth();
    if (hours >= this.limits.maxMachineHours * 0.8 && this.warned80 !== since && hours < this.limits.maxMachineHours) {
      this.warned80 = since;
      this.persist();
      raiseCard(this.host, { askId: `budget-80-${since}`, kind: 'notice', fields: { title: `Cloud workspaces used ${Math.round(hours)} of ${this.limits.maxMachineHours} machine-hours this month` } });
      this.host.audit('budget-warning', { hours: Math.round(hours), max: Math.round(this.limits.maxMachineHours) });
    }
    if (hours >= this.limits.maxMachineHours && this.budgetStopped !== since) {
      this.budgetStopped = since;
      this.persist();
      const before = [...this.runningIds()];
      const stopped = await this.stopAll('Monthly machine-hour budget reached');
      this.host.audit('budget-stop', { minutes: Math.round(hours * 60), maxMinutes: Math.round(this.limits.maxMachineHours * 60), machines: before, stopped });
      raiseCard(this.host, { askId: `budget-100-${since}`, kind: 'notice', fields: { title: 'Monthly machine-hour budget reached', machines: before } });
    }
    // Both limits are reconciled on every reading: a stop lifts once hours and dollars are both under (a raised limit, a new reading).
    if (costRead) liftBudgetIfUnder(this, since, hours);
    await this.reconcile();
  }

  /** The person raised the machine-hour budget: the stop lifts if the dollar budget is under too. */
  setBudget(maxMachineHours: number): void {
    this.limits.maxMachineHours = maxMachineHours;
    liftBudgetIfUnder(this, monthStart(this.now()), this.hoursThisMonth());
  }

  // ── Create (§7, §18.3) ───────────────────────────────────────────────────

  private hostOp(kind: string, op: { opId: string; payload: unknown; principal?: string }, _ctx: { at: number }): ReturnType<WorkspaceHooks['hostOp']> {
    if (kind === 'create') return this.create(op.opId, withProject(this, askedCreate(op.payload as CreateSpec, op.principal)));
    const target = String((op.payload as { workspaceId?: unknown })?.workspaceId ?? '');
    if (kind === 'archive-workspace') return Promise.resolve(requestArchive(this, target));
    if (kind === 'archive-ack') return acknowledgeArchive(this, target, String((op.payload as { hash?: unknown })?.hash ?? ''), String((op as { principal?: unknown }).principal ?? ''));
    if (kind === 'wake') {
      const id = String((op.payload as { workspaceId?: unknown })?.workspaceId ?? '');
      return this.wake(id).then((ok) => ({ state: ok ? 'applied' : 'refused', outcome: ok ? { workspaceId: id } : { reason: 'the workspace did not wake' } }));
    }
    return Promise.resolve(null);
  }

  /** Find a machine an earlier attempt with this `opId` created (Fly label `sideboard-op`). Throws when Fly does not answer. */
  async byOpLabel(opId: string) {
    const machines = await this.fly.listMachines(this.config.app);
    return machines.find((m) => m.metadata[LABELS.op] === opId && m.metadata[LABELS.stack] === this.config.stack) ?? null;
  }

  async create(opId: string, spec: CreateSpec, kept?: KeptMode): Promise<CreateResult> {
    if (!spec || typeof spec.project !== 'string' || !spec.project || typeof spec.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$|^$/.test(spec.repo)) {
      return { state: 'refused', outcome: { reason: spec?.projectId ? UNKNOWN_PROJECT : 'malformed create' } };
    }
    if (spec.pr !== undefined) return { state: 'refused', outcome: { reason: 'Starting a cloud workspace from a PR comes with Fork to cloud (S2c). Use its branch.' } }; // the shape takes one; that is S2c's (§20)
    // Two requests with one opId share one attempt (pool-create.ts keeps the durable half).
    const inflight = this.inflightCreates.get(opId);
    if (inflight) return inflight;
    const attempt = createOnce(this, opId, spec, kept).finally(() => this.inflightCreates.delete(opId));
    this.inflightCreates.set(opId, attempt);
    return attempt;
  }

  /** Preview recovery (§7, S2 check 13): a new volume and machine re-clone the pushed branch (pool-archive.ts). */
  recreate(workspaceId: string): Promise<{ workspaceId: string; machineId: string } | null> {
    return recreateWorkspaceOf(this, workspaceId);
  }

  /** Archive's teardown, only after a device durably kept the chat record (§18.5, T12j). */
  destroyWorkspace(workspaceId: string, reason: string): Promise<void> {
    return destroyWorkspaceOf(this, workspaceId, reason);
  }
}
