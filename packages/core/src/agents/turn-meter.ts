/**
 * The line every agent turn starts with: time since the chat's first prompt,
 * the chat's recorded spend, and what is left under a plan's cap. Facts only —
 * it sets no cap and asks for nothing.
 *
 * It goes in the turn's user message, not the system prompt: a clock in the
 * system prompt would change it every turn and miss the provider's cache.
 */
import { listOrderEdges, listOrderPlans } from '../order/order.js';
import { orderSnapshotFromThread, orderTargetMatches, type OrderPlan } from '../order/order-model.js';
import {
  formatUsd,
  orchestrationChatUsage,
  orderSpendRemaining,
  recordedChatUsage,
  type OrderSpendLimit,
} from '../order/order-spend.js';
import { readThread } from '../store/thread-store.js';
import type { Thread, TokenUsage } from '../types/thread.js';
import { planModeTurnInstruction } from './types.js';
import { totalTokens } from './usage.js';

/** A plan's limits plus the spend they are measured against. */
export type TurnMeterCap = OrderSpendLimit & {
  /** Recorded usage of the orchestration chat that owns the plan. */
  usage: TokenUsage | null;
  /** The meter's chat is that orchestration chat. */
  own: boolean;
};

/** Ms since the chat's first prompt; null before there is one. */
export function sinceFirstPromptMs(
  thread: Pick<Thread, 'messages' | 'compactedMessages'>,
  now: number = Date.now(),
): number | null {
  let first: number | null = null;
  for (const m of [...(thread.compactedMessages ?? []), ...thread.messages]) {
    if (m.role !== 'user') continue;
    const at = Date.parse(m.ts);
    if (Number.isFinite(at) && (first == null || at < first)) first = at;
  }
  return first == null ? null : Math.max(0, now - first);
}

/** `45s`, `12m`, `2h 14m`, `3d 4h`. */
export function formatElapsed(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

const count = (n: number) => n.toLocaleString('en-US');

/** Sub-cent spend is still spend: never print it as $0.00. */
const money = (n: number) => (n > 0 && n < 0.005 ? '<$0.01' : formatUsd(n));

function formatRecordedSpend(usage: TokenUsage | null): string {
  if (usage?.costUsd != null) return money(usage.costUsd);
  const tokens = usage ? totalTokens(usage) : 0;
  return tokens > 0 ? `${count(tokens)} tokens` : 'none yet';
}

function formatCap(cap: TurnMeterCap): string[] {
  const left = orderSpendRemaining(cap, cap.usage);
  const on = cap.own ? '' : " on the orchestration chat's spend";
  const out: string[] = [];
  if (cap.spendLimitUsd != null) {
    const rest = left.usd == null ? 'no USD recorded against it' : `${money(left.usd)} left`;
    out.push(`plan cap ${formatUsd(cap.spendLimitUsd)}${on}, ${rest}`);
  }
  if (cap.tokenBudget != null) {
    out.push(`plan budget ${count(cap.tokenBudget)} tokens${on}, ${count(left.tokens ?? 0)} left`);
  }
  return out;
}

export function formatTurnMeter(input: {
  elapsedMs: number;
  usage: TokenUsage | null;
  cap?: TurnMeterCap | null;
}): string {
  const parts = [
    `${formatElapsed(input.elapsedMs)} since this chat's first prompt`,
    `this chat's recorded spend: ${formatRecordedSpend(input.usage)}`,
    ...(input.cap ? formatCap(input.cap) : []),
  ];
  return `Turn meter: ${parts.join('; ')}.`;
}

/**
 * The capped plan this chat belongs to: the one it owns, else the nearest
 * orchestration above it, else one that names it as a step.
 */
function cappedPlanFor(thread: Thread): OrderPlan | null {
  const plans = listOrderPlans().filter(
    (p) => p.ownerThreadId && (p.spendLimitUsd != null || p.tokenBudget != null),
  );
  if (plans.length === 0) return null;
  const seen = new Set<string>();
  let cursor: Thread | null = thread;
  while (cursor && !seen.has(cursor.id)) {
    const id: string = cursor.id;
    seen.add(id);
    const owned = plans.find((p) => p.ownerThreadId === id);
    if (owned) return owned;
    cursor = cursor.parentThreadId ? readThread(cursor.parentThreadId) : null;
  }
  const self = orderSnapshotFromThread(thread);
  const edges = listOrderEdges();
  return (
    plans.find((p) =>
      edges.some(
        (e) =>
          e.planId === p.id &&
          (orderTargetMatches(e.subject, self) || orderTargetMatches(e.waitsOn, self)),
      ),
    ) ?? null
  );
}

function capFor(thread: Thread): TurnMeterCap | null {
  try {
    const plan = cappedPlanFor(thread);
    if (!plan) return null;
    const own = plan.ownerThreadId === thread.id;
    return {
      spendLimitUsd: plan.spendLimitUsd,
      tokenBudget: plan.tokenBudget,
      usage: own ? recordedChatUsage(thread) : orchestrationChatUsage(plan.ownerThreadId),
      own,
    };
  } catch {
    // An unreadable planner must not fail the turn; the meter drops the cap.
    return null;
  }
}

/** The meter for a turn that is about to start on `thread`. */
export function turnMeterLine(thread: Thread, now: number = Date.now()): string {
  return formatTurnMeter({
    elapsedMs: sinceFirstPromptMs(thread, now) ?? 0,
    usage: recordedChatUsage(thread),
    cap: capFor(thread),
  });
}

/** What every turn's user message opens with: the meter, then plan mode on or off. */
export function turnOpening(thread: Thread): string {
  return `${turnMeterLine(thread)}\n\n${planModeTurnInstruction(thread.planMode)}`;
}
