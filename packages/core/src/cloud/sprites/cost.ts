import { isAutomationResource, stackPrefix } from './naming.js';
import type { UsageRow } from './sprites-api.js';

/**
 * Sprites spend from `/v1/usage` (docs/system/self-hosted-cloud.md §21.9,
 * §21.14). The API reports quantities; this prices them at list rates read
 * 2026-12-15, before credits. CPU and memory are billed on use, and storage
 * writes are the largest idle line, so all four count.
 */

export const LIST_PRICES = {
  cpuPerHour: 0.0385,
  memoryPerGbHour: 0.021875,
  hotStoragePerGibHour: 0.000683,
  writesPerThousand: 0.005,
} as const;

/** A usage row older than this, for a Sprite that may be running, is unknown: the meter treats it as running (§2.4). */
export const USAGE_STALE_MS = 5 * 60_000;

export function rowCents(r: UsageRow): number {
  const usd =
    (r.cpuSec / 3600) * LIST_PRICES.cpuPerHour +
    (r.memoryByteSec / 1e9 / 3600) * LIST_PRICES.memoryPerGbHour +
    (r.hotStorageByteSec / 2 ** 30 / 3600) * LIST_PRICES.hotStoragePerGibHour +
    (r.writeRequests / 1000) * LIST_PRICES.writesPerThousand;
  return usd * 100;
}

/** A stack's spend in cents: every Sprite under `prefix`, deleted ones included. */
export function stackCents(rows: UsageRow[], prefix: string): number {
  return rows.filter((r) => r.sprite.startsWith(prefix)).reduce((sum, r) => sum + rowCents(r), 0);
}

/** The workspaces' budget: the stack's Sprites (workspaces and templates) and none of the automations', which have their own. */
export function workspaceCents(rows: UsageRow[], stack: string): number {
  return stackCents(rows.filter((r) => !isAutomationResource(stack, r.sprite)), stackPrefix(stack));
}

/** The automations' budget: their Sprites and their template. */
export function automationCents(rows: UsageRow[], stack: string): number {
  return rows.filter((r) => isAutomationResource(stack, r.sprite)).reduce((sum, r) => sum + rowCents(r), 0);
}
