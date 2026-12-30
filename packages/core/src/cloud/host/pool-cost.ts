import { randomBytes } from 'node:crypto';
import { toB64url } from '../encoding.js';
import type { CloudHost } from './cloud-host.js';
import { openCards, raiseCard, resolveCard } from './host-journal-ops.js';
import type { WorkspacePoolManager } from './host-pool.js';
import { isRunRow, placesTaken } from './pool-runs.js';

/**
 * The budget in dollars (docs/system/self-hosted-cloud.md §21.9), next to the
 * machine-hour budget, for a compute that can price its own usage (Sprites:
 * `/v1/usage` at list prices). At 80% a Needs you row; at 100% every running
 * workspace is stopped and nothing starts until the month turns or the person
 * raises the budget. A usage read that fails or is stale returns false: the
 * meter then counts usage as unreconciled and renews no lease, so the
 * workspaces stop on their own (§2.4: unknown is treated as running).
 */
export async function meterCost(pool: WorkspacePoolManager, since: number): Promise<boolean> {
  const max = pool.limits.maxMonthlyCents;
  if (!pool.fly.monthCents || !max) return true;
  let cents: number;
  try {
    cents = await pool.fly.monthCents(pool.config.app, since);
  } catch (err) {
    pool.host.audit('usage-read-failed', { error: String((err as Error).message ?? err).slice(0, 160) });
    return false;
  }
  pool.centsThisMonth = cents;
  await stopOverLimit(pool, since);
  if (cents >= max * 0.8 && cents < max && pool.costWarned !== since) {
    pool.costWarned = since;
    raiseCard(pool.host, { askId: `spend-80-${since}`, kind: 'notice', fields: { title: `Cloud workspaces spent $${(cents / 100).toFixed(2)} of $${(max / 100).toFixed(2)} this month` } });
    pool.host.audit('spend-warning', { cents: Math.round(cents), max });
  }
  if (cents >= max && pool.budgetStopped !== since) {
    pool.budgetStopped = since;
    pool.persist();
    const before = [...placesTaken(pool)];
    const stopped = await pool.stopAll('Monthly spend budget reached', true);
    pool.host.audit('spend-stop', { cents: Math.round(cents), max, machines: before, stopped });
    raiseCard(pool.host, { askId: `spend-100-${since}`, kind: 'notice', fields: { title: 'Monthly spend budget reached', machines: before } });
  }
  return true;
}

const overLimit = new WeakMap<WorkspacePoolManager, { since: number; machines: Set<string> }>();

/**
 * Each workspace's own limit, held here as well as by Fly (§21.9). Only the
 * person's login can set Fly's, so a workspace made while their Mac is away has
 * none there until it is back: the Mac sends the amount ahead, and the host
 * stops a workspace that reaches it and starts it no more that month.
 */
async function stopOverLimit(pool: WorkspacePoolManager, since: number): Promise<void> {
  const max = pool.limits.maxWorkspaceCents;
  if (!max || !pool.fly.machineCents) return;
  const held = overLimit.get(pool);
  const machines = held?.since === since ? held.machines : new Set<string>();
  overLimit.set(pool, { since, machines });
  for (const row of pool.host.machines.all()) {
    const id = row.machineId;
    if (!id || row.state === 'archived' || isRunRow(row)) continue;
    const cents = pool.fly.machineCents(id);
    // A raised limit lets it start again.
    if (cents < max) {
      machines.delete(id);
      continue;
    }
    if (!machines.has(id)) {
      machines.add(id);
      pool.host.audit('spend-workspace-stop', { workspace: row.workspaceId, machine: id, cents: Math.round(cents), max });
      raiseCard(pool.host, { askId: `spend-ws-${since}-${id}`, kind: 'notice', fields: { title: `A cloud workspace reached its $${(max / 100).toFixed(2)} spend limit for the month` } });
    }
    if (pool.runningIds().has(id)) await pool.stop(row.workspaceId, 'Workspace spend limit reached').catch(() => false);
  }
}

/** Why this machine may not start: its own limit is reached this month. Null: it may. */
export function overWorkspaceLimit(pool: WorkspacePoolManager, machineId: string, since: number): string | null {
  const held = overLimit.get(pool);
  const max = pool.limits.maxWorkspaceCents;
  return max && held?.since === since && held.machines.has(machineId) ? `this workspace reached its $${(max / 100).toFixed(2)} spend limit for the month` : null;
}

/** Over either monthly limit: machine-hours, or dollars where the compute prices its usage. */
export function budgetOver(pool: WorkspacePoolManager, hours: number): boolean {
  const max = pool.limits.maxMonthlyCents;
  return hours >= pool.limits.maxMachineHours || Boolean(max && pool.centsThisMonth >= max);
}

/**
 * Lift this month's budget stop once both limits are under (review blocker 8):
 * a person who raises either limit, by `setBudget` or by a redeploy whose
 * env carries the new `maxMonthlyCents`, gets their workspaces back at the
 * next reading, with no manual reset.
 */
export function liftBudgetIfUnder(pool: WorkspacePoolManager, since: number, hours: number): void {
  if (pool.budgetStopped !== since || budgetOver(pool, hours)) return;
  pool.budgetStopped = null;
  pool.persist();
  resolveCard(pool.host, `budget-100-${since}`, 'budget-raised');
  resolveCard(pool.host, `spend-100-${since}`, 'budget-raised');
  pool.host.audit('budget-lifted', { minutes: Math.round(hours * 60), cents: Math.round(pool.centsThisMonth) });
}

/**
 * The month turned: last month's budget notices (`spend-*`, `budget-*`, keyed by the
 * month's start) are history, so they close instead of staying in Needs you.
 */
export function closeLastMonthNotices(host: CloudHost, since: number): void {
  for (const askId of Object.keys(openCards(host))) {
    const m = /^(?:spend|budget)-(?:80|100|ws)-(\d+)(?:-.+)?$/.exec(askId);
    if (m && Number(m[1]) !== since) resolveCard(host, askId, 'month-ended');
  }
}

/**
 * A cap's refusal shows one open notice for that cap, so a burst of refusals does not pile
 * up (S2 check 22). It closes when that cap next admits something (closeCapNotices), so a
 * later refusal raises a new one, which a device has not dismissed.
 */
export function raiseCapNotice(host: CloudHost, cap: string, title: string, data: Record<string, unknown>): void {
  if (Object.values(openCards(host)).some((c) => c.kind === 'notice' && c.fields.cap === cap)) return;
  raiseCard(host, { askId: `cap-${cap}-${toB64url(randomBytes(6))}`, kind: 'notice', fields: { title, cap, ...data } });
}

/** An admission passed these caps: their open notices are no longer true. */
export function closeCapNotices(host: CloudHost, caps: readonly string[]): void {
  for (const [askId, c] of Object.entries(openCards(host))) if (c.kind === 'notice' && caps.includes(String(c.fields.cap))) resolveCard(host, askId, 'cap-admitted');
}
