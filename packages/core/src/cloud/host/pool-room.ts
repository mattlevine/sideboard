import { ledgerFind } from '../host-ledger.js';
import { isWorkspaceSize } from '../fly/fly-workspaces.js';
import { monthStart, type WorkspacePoolManager } from './host-pool.js';
import { overWorkspaceLimit } from './pool-cost.js';
import { isRunMachine, isRunRow, placesTaken, runRefusal } from './pool-runs.js';
import type { WorkspaceRow } from './machine-registry.js';

/**
 * Whether the pool has room for one more (docs/system/self-hosted-cloud.md §12):
 * what an admission checks before it reserves, asked without reserving by a
 * takeover before the Mac is told the cloud could continue (§25.3, F11). The
 * hourly create limit and the running limit pass by themselves, so they are
 * asked last: a takeover refused by one of them has nothing else in its way but
 * the other, and can wait.
 * `ahead`: others that will want the room first; `adds`: those of them that need
 * a new cloud workspace, or another machine. `cap`: null when the refusal is not
 * one of the person's limits.
 */

export type Refusal = { cap: string | null; data: Record<string, string | number | boolean | null>; title: string };

const HOUR = 60 * 60 * 1000;

const no = (title: string): Refusal => ({ cap: null, data: {}, title });
const cap = (name: string, title: string, data: Refusal['data'] = {}): Refusal => ({ cap: name, data, title });

function held(pool: WorkspacePoolManager): Refusal | null {
  if (pool.host.locked) return no('locked');
  if (!pool.ready) return no('your cloud host is reconciling with Fly; try again in a moment');
  return null;
}

const overBudget = (pool: WorkspacePoolManager) => pool.budgetStopped === monthStart(pool.now());

function full(pool: WorkspacePoolManager, key: string | null, ahead: number): Refusal | null {
  if (key !== null && pool.runningIds().has(key)) return null;
  const running = placesTaken(pool);
  const max = pool.limits.maxRunning;
  if (running.size + ahead < max) return null;
  return cap('max_running', ahead ? queueTitle(running.size, ahead) : `${max} cloud workspaces are already running`, { running: running.size, max });
}

/** Those running and those waiting are said apart: the sum is not a count of what runs. */
function queueTitle(running: number, ahead: number): string {
  const count = (n: number) => `${n} cloud workspace${n === 1 ? '' : 's'}`;
  if (!running) return `${count(ahead)} ${ahead === 1 ? 'is' : 'are'} ahead in line`;
  return `${count(running)} ${running === 1 ? 'is' : 'are'} running and ${ahead} more ${ahead === 1 ? 'is' : 'are'} ahead in line`;
}

/** As for the running limit: those that will create first are not said to have been created. */
function createsTitle(recent: number, ahead: number, max: number): string {
  const count = `${recent} cloud workspace${recent === 1 ? ' was' : 's were'} created in the last hour`;
  // The hour is named either way: without it this reads like waiting on the running limit.
  if (!recent) return `${ahead} cloud workspace${ahead === 1 ? ' is' : 's are'} ahead in line, and only ${max} may be created in an hour`;
  return `${count} and ${ahead} more ${ahead === 1 ? 'is' : 'are'} ahead in line`;
}

/** Starting a machine that exists. */
export function startRefusal(pool: WorkspacePoolManager, machineId: string, ahead = 0): Refusal | null {
  const wait = held(pool);
  if (wait) return wait;
  if (isRunMachine(pool, machineId)) {
    const why = runRefusal(pool, machineId);
    return why ? no(why) : null;
  }
  if (overBudget(pool)) return cap('max_machine_hours', 'Monthly machine-hour budget reached');
  const spent = overWorkspaceLimit(pool, machineId, monthStart(pool.now()));
  if (spent) return no(spent);
  return full(pool, machineId, ahead);
}

/** Creating one. `spare`: workspaces that do not count, because they make way (or are the one being made). `run`: a prompt run's, which is held to the automations' budget instead. */
export function createRefusal(pool: WorkspacePoolManager, size: string, key: string | null, spare: (row: WorkspaceRow) => boolean, ahead = 0, adds = { creates: ahead, machines: ahead }, run = false): Refusal | null {
  const wait = held(pool);
  if (wait) return wait;
  if (!pool.limits.sizes.includes(size) || !isWorkspaceSize(size)) return cap('sizes', `Size ${size} is not allowed (performance and GPU sizes never are)`, { size: size.slice(0, 40) });
  const { maxMachines, maxCreatesPerHour } = pool.limits;
  const live = pool.host.machines.all().filter((r) => r.state !== 'archived' && r.state !== 'failed' && !isRunRow(r) && !spare(r)).length;
  const spent = run ? runRefusal(pool, null) : null;
  if (spent) return no(spent);
  if (!run && live + adds.machines >= maxMachines) return cap('max_machines', `${maxMachines} cloud workspaces exist already`, { machines: live, max: maxMachines });
  if (!run && overBudget(pool)) return cap('max_machine_hours', 'Monthly machine-hour budget reached');
  const hourAgo = pool.now() - HOUR;
  const recent = ledgerFind(pool.host.ledger, 'machine').filter((e) => e.data.op === 'create' && e.time > hourAgo).length;
  if (recent + adds.creates >= maxCreatesPerHour) {
    const title = adds.creates ? createsTitle(recent, adds.creates, maxCreatesPerHour) : `${maxCreatesPerHour} cloud workspaces were created in the last hour`;
    return cap('max_creates_per_hour', title, { creates: recent, max: maxCreatesPerHour });
  }
  return run ? null : full(pool, key, ahead);
}
