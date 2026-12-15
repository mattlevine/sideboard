import { FlyHttpError } from '../fly/fly-http.js';
import type { WorkspacePoolManager } from './host-pool.js';

/**
 * Start a stopped workspace machine, robust to Fly's mid-transition answer
 * (§7, a wake right after a stop). Found on the fixture (run 7): a wake that
 * reached a machine still stopping was refused.
 *
 * - Fly says the machine is `stopping`, or answers a start with 412 /
 *   `failed_precondition`: wait for `stopped` with Fly's `wait`, pinned to the
 *   machine's version, then start again.
 * - Retries back off (250 ms, doubling, at most 4 s) within the start timeout.
 *   Each one is audited (`start-retry`). The caller's slot reservation stays
 *   throughout.
 * - Past the bound, it audits `start-refused` and throws a clear error. The
 *   caller treats it like any failed start: the reservation stays until a
 *   read shows the machine's state.
 * - Any other error is thrown as it came.
 */
export async function startWhenStopped(pool: WorkspacePoolManager, workspaceId: string, machineId: string, timeoutS: number): Promise<void> {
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
