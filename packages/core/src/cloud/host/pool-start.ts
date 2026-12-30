import { FlyHttpError } from '../fly/fly-http.js';
import type { FlyMachineState } from '../fly/fly-api.js';
import { monthStart, type WorkspacePoolManager } from './host-pool.js';
import { overWorkspaceLimit } from './pool-cost.js';
import { isRunRow, runRefusal } from './pool-runs.js';
import type { WorkspaceRow } from './machine-registry.js';

/** A wake that may no longer start its machine (Lock, hold, the budget stop, a revoke, `stopAll`). */
export class WakeCancelled extends Error {}

/**
 * Why a wake begun now may not start this row's machine, asked right before
 * every start attempt and again after one: Lock, hold, the monthly budget
 * stop, the workspace's own spend limit, a `stopAll` (Lock, the budget) since
 * the wake began, or a revoke of the machine's project (or of every project)
 * since then. Null: it may.
 */
export function wakeGate(pool: WorkspacePoolManager, row: WorkspaceRow): () => string | null {
  const epoch = pool.stopEpoch;
  const revokes = () => (pool.revokes.get(row.project) ?? 0) + (pool.revokes.get('') ?? 0);
  const revoked = revokes();
  return () => {
    if (pool.host.locked) return 'locked';
    if (pool.host.hostState !== 'serving') return 'the cloud host is in hold';
    if (isRunRow(row)) {
      // The automations' money; the workspaces' budgets and their stops pass it by.
      const why = runRefusal(pool, row.machineId);
      if (why) return why;
    } else {
      if (pool.budgetStopped === monthStart(pool.now())) return 'the monthly machine-hour budget is reached';
      const spent = row.machineId ? overWorkspaceLimit(pool, row.machineId, monthStart(pool.now())) : null;
      if (spent) return spent;
      if (pool.stopEpoch !== epoch) return 'every machine was stopped while this wake waited';
    }
    if (revokes() !== revoked) return 'a key this project uses was revoked while this wake waited';
    return null;
  };
}

/**
 * What Fly's own record says a machine's state is. A machine can go with no
 * channel ever closing here: one that died while this host was not running, or
 * one that started and whose workspace never connected. It would read as on for
 * good, and so would the turn it died in (born-return.ts).
 */
export async function noteFlyState(pool: WorkspacePoolManager, row: WorkspaceRow, state: FlyMachineState): Promise<void> {
  const machineId = row.machineId!;
  pool.states.set(machineId, state);
  const unheard = () => {
    const now = pool.host.machines.byWorkspace(row.workspaceId);
    return (now?.state === 'started' || now?.state === 'starting') && !pool.host.router.control(machineId) && !pool.reservations.has(machineId);
  };
  if (state !== 'stopped' || !unheard()) return;
  // Read again: the events are a moment old, and a start made since then must not be undone.
  const machine = await pool.fly.getMachine(pool.config.app, machineId).catch(() => undefined);
  // `suspended`: how a Sprite that is not running can read.
  if ((machine?.state === 'stopped' || machine?.state === 'suspended') && unheard()) pool.host.machines.update(row.workspaceId, { state: 'stopped' });
}

/**
 * Wake a stopped workspace (§7): admitted (one synchronous step, which
 * reserves the slot), then started through `startWhenStopped`.
 * - **Cancelled:** the gate refused before any start went out. The machine
 *   was not started, so the reservation is released.
 * - **Raced:** a start went out and the gate refused after it (Lock landed
 *   while Fly was answering). The wake stops the machine again itself, since
 *   Lock's `stopAll` may have listed it before it was running.
 * - **Any other failure** is ambiguous: the reservation stays until a Fly read
 *   decides.
 */
export async function wakeOf(pool: WorkspacePoolManager, workspaceId: string): Promise<boolean> {
  const row = pool.host.machines.byWorkspace(workspaceId);
  if (!row?.machineId || row.state === 'archived' || row.state === 'quarantined') return false;
  const machineId = row.machineId;
  if (pool.host.router.control(machineId) && pool.states.get(machineId) !== 'stopped') return true;
  const mayStart = wakeGate(pool, row);
  if (!pool.admitStart(row).ok) return false;
  const timeoutS = pool.opts.startTimeoutS ?? 60;
  const raced = async (): Promise<boolean> => {
    const reason = mayStart();
    if (!reason) return false;
    pool.host.audit('wake-raced-stopped', { workspace: workspaceId, machine: machineId, reason });
    pool.states.set(machineId, 'starting');
    await pool.stop(workspaceId, reason).catch(() => unknown(new Error(`stopping again after ${reason} failed`)));
    return true;
  };
  const unknown = (err: Error) => {
    const r = pool.reservations.get(machineId);
    if (r) r.unknown = true;
    pool.host.audit('start-unknown', { workspace: workspaceId, machine: machineId, error: err.message.slice(0, 120) });
  };
  try {
    await startWhenStopped(pool, workspaceId, machineId, timeoutS, mayStart);
    if (await raced()) return false;
    pool.states.set(machineId, 'starting');
    await pool.fly.waitMachine(pool.config.app, machineId, 'started', timeoutS);
    if (await raced()) return false;
  } catch (err) {
    if (err instanceof WakeCancelled) {
      pool.releaseReservation(machineId);
      return false;
    }
    unknown(err as Error);
    return false;
  }
  pool.states.set(machineId, 'started');
  pool.releaseReservation(machineId);
  pool.host.machines.update(workspaceId, { state: 'starting' });
  pool.host.audit('machine-started', { workspace: workspaceId, machine: machineId });
  return pool.workspaces.waitReady(workspaceId, pool.opts.readyTimeoutMs ?? 60_000);
}

/**
 * Start a stopped workspace machine, robust to Fly's mid-transition answer
 * (§7, a wake right after a stop). Found on the fixture (run 7): a wake that
 * reached a machine still stopping was refused.
 *
 * - Fly says the machine is `stopping`, or answers a start with 412 /
 *   `failed_precondition`: wait for `stopped` with Fly's `wait`, pinned to the
 *   machine's version, then start again.
 * - Right before every start, `mayStart` decides again (`wakeGate`): a wake
 *   that waited through Lock, hold, the budget stop or a revoke is cancelled
 *   (`wake-cancelled`, `WakeCancelled`) and starts nothing.
 * - Retries back off (250 ms, doubling, at most 4 s) within the start timeout.
 *   Each one is audited (`start-retry`). The caller's slot reservation stays
 *   throughout.
 * - Past the bound, it audits `start-refused` and throws a clear error. The
 *   caller treats it like any failed start: the reservation stays until a
 *   read shows the machine's state.
 * - Any other error is thrown as it came.
 */
export async function startWhenStopped(pool: WorkspacePoolManager, workspaceId: string, machineId: string, timeoutS: number, mayStart: () => string | null = () => null): Promise<void> {
  const app = pool.config.app;
  const deadline = Date.now() + timeoutS * 1000;
  let backoff = 250;
  let lastState = 'unknown';
  for (let attempt = 1; ; attempt++) {
    const m = await pool.fly.getMachine(app, machineId);
    lastState = m?.state ?? 'gone';
    if (m?.state === 'stopping') {
      pool.host.audit('start-retry', { workspace: workspaceId, machine: machineId, attempt, reason: 'stopping' });
      await waitStopped(pool, machineId, m.version, deadline);
    }
    // Admission again, right before every start (after a wait or a backoff too): Lock, hold, the budget, a revoke.
    const refused = mayStart();
    if (refused) {
      pool.host.audit('wake-cancelled', { workspace: workspaceId, machine: machineId, attempt, reason: refused });
      throw new WakeCancelled(refused);
    }
    try {
      await pool.fly.startMachine(app, machineId);
      return;
    } catch (err) {
      if (!midTransition(err)) throw err;
      pool.host.audit('start-retry', { workspace: workspaceId, machine: machineId, attempt, reason: (err as Error).message.slice(0, 120) });
    }
    if (Date.now() + backoff >= deadline) {
      const reason = `Fly would not start the machine: it was still ${lastState} after ${attempt} tries in ${timeoutS} s`;
      pool.host.audit('start-refused', { workspace: workspaceId, machine: machineId, attempts: attempt, reason });
      throw new Error(reason);
    }
    await new Promise((r) => setTimeout(r, backoff));
    backoff = Math.min(backoff * 2, 4000);
  }
}

/** Fly's answer to a start on a machine that is not yet stopped. */
function midTransition(err: unknown): boolean {
  return err instanceof FlyHttpError && (err.status === 412 || /failed_precondition/i.test(err.message));
}

async function waitStopped(pool: WorkspacePoolManager, machineId: string, version: string | undefined, deadline: number): Promise<void> {
  const left = Math.ceil((deadline - Date.now()) / 1000);
  if (left < 1) return;
  try {
    await pool.fly.waitMachine(pool.config.app, machineId, 'stopped', Math.min(left, 60), version);
  } catch (err) {
    // A wait that timed out (408) falls through to the start, whose answer decides.
    if (!(err instanceof FlyHttpError && err.status === 408)) throw err;
  }
}
