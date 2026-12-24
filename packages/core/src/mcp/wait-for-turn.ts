import { classifyTurnFailure, type TurnFailureClass } from '../agents/turn-failure-class.js';
import { needsCoordinatorAction, type TaskState } from '../orchestrator/task-state.js';
import type { AgentBlockSource } from '../types/agent-block.js';
import type { TokenUsage } from '../types/thread.js';
import { waitingChildNext } from '../orchestrator/notify-orchestrator.js';
import { waitEventFields, waitInboxReady, type WaitEvent, type WaitReports } from '../orchestrator/wait-inbox.js';
import type { Orchestrator } from '../orchestrator/orchestrator.js';

/**
 * MCP clients (Cursor, Claude Code) often kill a tool call around 60s.
 * wait_for_turn must return before that with a progress snapshot so the
 * coordinator can loop instead of assuming the worktree hung.
 */
export const MCP_WAIT_FOR_TURN_MAX_MS = 45_000;

export function mcpWaitForTurnTimeoutMs(requested?: number): number {
  const n = requested ?? MCP_WAIT_FOR_TURN_MAX_MS;
  if (!Number.isFinite(n)) return MCP_WAIT_FOR_TURN_MAX_MS;
  return Math.min(Math.max(1_000, Math.floor(n)), MCP_WAIT_FOR_TURN_MAX_MS);
}

export const MCP_WAIT_STILL_RUNNING_HINT =
  'Child is still working. Call wait_for_turn again. Do not send_to_chat a check-in (that steers / interrupts) or assume a hang while progress is updating.';

export const MCP_WAIT_QUEUED_HINT =
  'Child is queued waiting for a concurrency slot — it has not started yet. Call wait_for_turn again. Do not send_to_chat a check-in (that steers / interrupts), force_stop, or assume it failed to start.';

export function mcpWaitStillRunningHint(status: string): string {
  return status === 'queued' ? MCP_WAIT_QUEUED_HINT : MCP_WAIT_STILL_RUNNING_HINT;
}

export const MCP_WAIT_STOPPED_HINT =
  'Child was stopped before the turn finished. Do not treat this as success. send_to_chat to resume, or tell the user.';

export const MCP_WAIT_BROKEN_HINT =
  'Child worktree is broken (missing on disk). Tell the user — do not treat this as success.';

export const MCP_WAIT_ERROR_HINT =
  'Child turn failed. lastError/text is the failure — switch agent, tell the user, or retry. Do not treat empty text as success.';

/** auth, quota, and refused are not a retry. timeout and runner can be one. */
export function mcpWaitFailureHint(failureClass: TurnFailureClass | null): string {
  if (failureClass === 'auth' || failureClass === 'quota' || failureClass === 'refused') {
    return `Child turn failed (${failureClass}). Do not retry the same request. Tell the user or switch agent.`;
  }
  if (failureClass === 'timeout' || failureClass === 'runner') {
    return `Child turn failed (${failureClass}). One retry is reasonable. Do not treat empty text as success.`;
  }
  return MCP_WAIT_ERROR_HINT;
}

export const MCP_WAIT_INPUT_REQUIRED_HINT =
  'Child asked the user a question (ask_user). taskState is input-required. Wait for the user to answer in that chat — do not send_to_chat a check-in.';

/** Hint when wait_for_turn / get_turn_result is no longer stillRunning. */
export function mcpWaitFinishedHint(status: string): string | undefined {
  if (status === 'stopped') return MCP_WAIT_STOPPED_HINT;
  if (status === 'broken') return MCP_WAIT_BROKEN_HINT;
  if (status === 'error') return MCP_WAIT_ERROR_HINT;
  return undefined;
}

/**
 * Coordinator hint from A2A-style taskState (preferred over ThreadStatus).
 * `status` still distinguishes broken vs other failures.
 */
export function mcpWaitTaskHint(
  taskState: TaskState,
  status?: string,
  blockedReason?: string | null,
  failureClass?: TurnFailureClass | null,
): string | undefined {
  const why = blockedReason?.trim();
  if (why && taskState !== 'failed' && taskState !== 'canceled') {
    if (taskState === 'submitted' || taskState === 'working') {
      return `Child is blocked: ${why} It has not finished the turn. Do not send_to_chat a check-in.`;
    }
    if (taskState === 'input-required') {
      return `Child is blocked: ${why} ${waitingChildNext('Wait for the user in that chat — do not send_to_chat a check-in.')}`;
    }
    return `Child is blocked: ${why} Help if this is your child; otherwise tell the user. Do not send_to_chat a check-in.`;
  }
  switch (taskState) {
    case 'submitted':
      return MCP_WAIT_QUEUED_HINT;
    case 'working':
      return MCP_WAIT_STILL_RUNNING_HINT;
    case 'input-required':
      return waitingChildNext(MCP_WAIT_INPUT_REQUIRED_HINT);
    case 'canceled':
      return MCP_WAIT_STOPPED_HINT;
    case 'failed':
      return status === 'broken' ? MCP_WAIT_BROKEN_HINT : mcpWaitFailureHint(failureClass ?? null);
    default:
      return undefined;
  }
}

export function nonemptyIso(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** Live sidecar while running; last transcript/thread stamp once the turn ends. */
export function lastActivityAtForWait(
  stillRunning: boolean,
  liveUpdatedAt: string | null | undefined,
  fallbacks: Array<string | null | undefined>,
): string | null {
  if (stillRunning) return nonemptyIso(liveUpdatedAt);
  for (const value of fallbacks) {
    const iso = nonemptyIso(value);
    if (iso) return iso;
  }
  return null;
}

/** Payload for MCP `wait_for_turn` and Agent RPC `turn.wait`. */
export type WaitForTurnToolResult = {
  id: string;
  status: string;
  taskState: TaskState;
  text: string;
  lastError: string | null;
  stillRunning: boolean;
  progress: string | null;
  lastActivityAt: string | null;
  /** Last finished agent turn tokens + costUsd when reported. Null while stillRunning. costUsd is this turn; sessionCostUsd is the provider session total when present. */
  usage: TokenUsage | null;
  /**
   * Ms since the child chat's first prompt, as of this result. Omitted on older
   * fixtures; live results always set it (null before a first prompt).
   */
  sinceFirstPromptMs?: number | null;
  /**
   * Why the child is waiting on a person. Omitted on older fixtures;
   * live results always set it (null when not blocked).
   */
  blockedReason?: string | null;
  blockedSource?: AgentBlockSource | null;
  /** Why an owned worker's PR does not yet meet its Done-when. Null or omitted when nothing is unmet. */
  doneWhen?: string | null;
  /**
   * Set when taskState is failed and the error text classifies.
   * Omitted on older fixtures; live results set it (null when not a failure).
   */
  failureClass?: TurnFailureClass | null;
  hint: string | undefined;
  incomplete: boolean;
  /**
   * News from other chats the caller owns that arrived during the wait
   * (`wait-inbox.ts`). A wait returns early for it; it is delivered here and
   * starts no turn. Omitted when there is none.
   */
  events?: WaitEvent[];
  eventsHint?: string;
};

export function waitForTurnToolResult(input: {
  id: string;
  status: string;
  taskState: TaskState;
  text: string;
  lastError: string | null;
  stillRunning: boolean;
  progress: string | null;
  lastActivityAt: string | null;
  usage?: TokenUsage | null;
  sinceFirstPromptMs?: number | null;
  blockedReason?: string | null;
  blockedSource?: AgentBlockSource | null;
  doneWhen?: string | null;
}): WaitForTurnToolResult {
  const blockedReason = input.blockedReason?.trim() ? input.blockedReason.trim() : null;
  const waiting =
    Boolean(blockedReason) &&
    !input.stillRunning &&
    input.taskState !== 'failed' &&
    input.taskState !== 'canceled';
  const failureClass =
    input.taskState === 'failed' && input.status !== 'broken'
      ? classifyTurnFailure(input.lastError || input.text)
      : null;
  return {
    ...input,
    usage: input.usage ?? null,
    sinceFirstPromptMs: input.sinceFirstPromptMs ?? null,
    blockedReason,
    blockedSource: blockedReason ? input.blockedSource ?? null : null,
    failureClass,
    hint: mcpWaitTaskHint(input.taskState, input.status, blockedReason, failureClass),
    incomplete: needsCoordinatorAction(input.taskState) || waiting,
  };
}

/**
 * Wait on `ref`, returning early (still running) when `callerId` has news. It
 * takes nothing: the caller takes the news (`withWaitEvents`) on the path that
 * returns the result, so an abandoned wait (an Agent RPC hold that timed out)
 * can never consume an event.
 */
export async function waitForTurnUntilNews(
  orch: Pick<Orchestrator, 'waitForTurn' | 'getTurnResult'>,
  ref: string,
  timeoutMs: number,
  callerId?: string | null,
  until: () => boolean = () => waitInboxReady(callerId),
): Promise<WaitForTurnToolResult> {
  const thread = await orch.waitForTurn(ref, timeoutMs, { resolveIfStillRunning: true, until });
  const r = orch.getTurnResult(thread.id);
  return waitForTurnToolResult({
    id: thread.id,
    status: r.status,
    taskState: r.taskState,
    text: r.text,
    lastError: r.lastError,
    stillRunning: r.stillRunning,
    progress: r.progress,
    lastActivityAt: r.lastActivityAt,
    usage: r.usage,
    sinceFirstPromptMs: r.sinceFirstPromptMs,
    blockedReason: r.blockedReason,
    blockedSource: r.blockedSource,
    doneWhen: r.doneWhen,
  });
}

/**
 * `result` plus the caller's news as `events` (`wait-inbox.ts`), taken now.
 * Call it only where `result` goes back to the caller. `reports`: what a
 * `wait_for_turn` result says about its own chat (omit for a job wait).
 */
export async function withWaitEvents<T extends object>(
  orch: Pick<Orchestrator, 'takeWaitEvents'>,
  callerId: string | null | undefined,
  result: T,
  reports?: WaitReports,
): Promise<T & { events?: WaitEvent[]; eventsHint?: string }> {
  if (!waitInboxReady(callerId)) return result;
  return { ...result, ...waitEventFields(await orch.takeWaitEvents(callerId, { reports })) };
}

/** What a `wait_for_turn` result reports about the chat it waited on. */
export const turnReports = (r: Pick<WaitForTurnToolResult, 'id' | 'stillRunning'>): WaitReports => ({ chatId: r.id, stillRunning: r.stillRunning });

/**
 * MCP `wait_for_turn`: one call that waits and returns, so it takes the news
 * itself, unless the client cancelled the call (`signal`): nobody reads that reply.
 */
export async function waitForTurnWithEvents(
  orch: Pick<Orchestrator, 'waitForTurn' | 'getTurnResult' | 'takeWaitEvents'>,
  ref: string,
  timeoutMs: number,
  callerId?: string | null,
  signal?: AbortSignal,
): Promise<WaitForTurnToolResult> {
  const result = await waitForTurnUntilNews(orch, ref, timeoutMs, callerId);
  return signal?.aborted ? result : withWaitEvents(orch, callerId, result, turnReports(result));
}
