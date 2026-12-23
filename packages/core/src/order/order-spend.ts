/**
 * Optional spend / token ceiling on an orchestration plan. execute_plan reads
 * the owner chat's recorded usage (TokenUsage / costUsd) and stops when the
 * chat is already at or over the limit.
 */
import { sumUsageList, totalTokens } from '../agents/usage.js';
import { readThread } from '../store/thread-store.js';
import type { Thread, TokenUsage } from '../types/thread.js';

export interface OrderSpendLimit {
  /** USD cap on this orchestration chat's recorded spend. */
  spendLimitUsd?: number;
  /** Token budget (billed input + output + cache) for this chat. */
  tokenBudget?: number;
}

function positiveOrThrow(label: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive number`);
  }
  return value;
}

/**
 * Parse spend fields from set_plan / persisted JSON.
 * `undefined` keeps the existing value; `null` clears; a positive number sets.
 */
export function resolveSpendLimitField(
  label: string,
  next: number | null | undefined,
  existing: number | undefined,
  opts?: { integer?: boolean },
): number | undefined {
  if (next === undefined) return existing;
  if (next == null) return undefined;
  const value = positiveOrThrow(label, next);
  return opts?.integer ? Math.floor(value) : value;
}

/** Keep only finite positive spend fields from a stored plan row. */
export function parseOrderSpendLimit(row: {
  spendLimitUsd?: unknown;
  tokenBudget?: unknown;
}): OrderSpendLimit {
  const out: OrderSpendLimit = {};
  if (typeof row.spendLimitUsd === 'number' && Number.isFinite(row.spendLimitUsd) && row.spendLimitUsd > 0) {
    out.spendLimitUsd = row.spendLimitUsd;
  }
  if (typeof row.tokenBudget === 'number' && Number.isFinite(row.tokenBudget) && row.tokenBudget > 0) {
    out.tokenBudget = Math.floor(row.tokenBudget);
  }
  return out;
}

export function orderSpendFields(limit: OrderSpendLimit): OrderSpendLimit {
  const out: OrderSpendLimit = {};
  if (limit.spendLimitUsd != null) out.spendLimitUsd = limit.spendLimitUsd;
  if (limit.tokenBudget != null) out.tokenBudget = limit.tokenBudget;
  return out;
}

/** A chat's recorded billed usage, compacted turns included. */
export function recordedChatUsage(
  thread: Pick<Thread, 'messages' | 'compactedMessages'>,
): TokenUsage | null {
  return sumUsageList([
    ...(thread.compactedMessages ?? []).map((m) => m.usage),
    ...thread.messages.map((m) => m.usage),
  ]);
}

/** Recorded billed usage for the orchestration chat that owns the plan. */
export function orchestrationChatUsage(ownerThreadId: string | undefined): TokenUsage | null {
  const id = ownerThreadId?.trim();
  if (!id) return null;
  try {
    const thread = readThread(id);
    return thread ? recordedChatUsage(thread) : null;
  } catch {
    return null;
  }
}

/**
 * What is left under each limit the plan sets, counted the way
 * {@link assertOrderSpendWithinLimit} counts it. `usd` is null when the chat
 * has usage but no recorded USD (the harness does not report cost).
 */
export function orderSpendRemaining(
  plan: OrderSpendLimit,
  usage: TokenUsage | null,
): { usd?: number | null; tokens?: number } {
  const out: { usd?: number | null; tokens?: number } = {};
  if (plan.spendLimitUsd != null) {
    const spent = usage ? usage.costUsd : 0;
    out.usd = spent == null ? null : Math.max(0, plan.spendLimitUsd - spent);
  }
  if (plan.tokenBudget != null) {
    out.tokens = Math.max(0, plan.tokenBudget - (usage ? totalTokens(usage) : 0));
  }
  return out;
}

export function formatUsd(n: number): string {
  return `$${n.toFixed(2)}`;
}

/**
 * Throws when the chat's recorded usage already meets or exceeds a plan limit.
 * No limit (or no recorded usage that hits it) returns without throwing.
 */
export function assertOrderSpendWithinLimit(
  plan: OrderSpendLimit,
  usage: TokenUsage | null,
): void {
  const costCap = plan.spendLimitUsd;
  const tokenCap = plan.tokenBudget;
  if (costCap == null && tokenCap == null) return;

  const cost = usage?.costUsd;
  const tokens = usage ? totalTokens(usage) : 0;
  const reasons: string[] = [];

  if (costCap != null && cost != null && cost >= costCap) {
    reasons.push(`spend ${formatUsd(cost)} meets or exceeds limit ${formatUsd(costCap)}`);
  }
  if (tokenCap != null && tokens >= tokenCap) {
    reasons.push(`tokens ${tokens.toLocaleString('en-US')} meet or exceed budget ${tokenCap.toLocaleString('en-US')}`);
  }
  if (reasons.length === 0) return;
  throw new Error(`Spend limit reached: ${reasons.join('; ')}. execute_plan will not start or continue steps.`);
}
