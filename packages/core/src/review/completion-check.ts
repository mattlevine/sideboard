import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { agentKindLabel } from '../agents/agent-label.js';
import { isReviewChat, prIdentity } from '../board/attention.js';
import { EVIDENCE_DIR, listEvidencePairs, type EvidencePair } from '../computer-use/evidence.js';
import { normalizePrState, samePrIdentity } from '../git/pr-merge-archive.js';
import { isOrchestratorThread } from '../store/global-workspace.js';
import { isGlobalThread } from '../store/orchestrator-thread.js';
import { readThread, updateThread } from '../store/thread-store.js';
import { threadsSharingWorktree } from '../threads/chat-tabs.js';
import { isCowboyThread, isPrimaryCheckoutThread } from '../threads/cowboy.js';
import type { CompletionCheck } from '../types/completion-check.js';
import type { Thread } from '../types/thread.js';
import {
  COMPLETION_SEND_BACK_LIMIT,
  completionCheckPrompt,
  completionCriteria,
  parseCompletionVerdict,
  sendBackPrompt,
  type CompletionVerdict,
} from './completion-check-prompt.js';
import {
  chooseChecker,
  errorText,
  livePr,
  oneShot,
  prDiff,
  runOneShotCheck,
  type CompletionCheckRunner,
  type LivePr,
} from './completion-check-runner.js';
import { readTaskBrief } from './request-review.js';
import type { ReviewAgentRef } from './review-agent.js';

export * from './completion-check-prompt.js';
export * from './completion-check-runner.js';

/**
 * Completion check (ROADMAP Now 4). When a workspace with `.context/brief.md`
 * first gets a PR, one headless, read-only call judges the PR diff and the
 * newest captures against the brief's Done-when. Misses go back to the worker
 * as a queued turn, at most {@link COMPLETION_SEND_BACK_LIMIT} times; the turn
 * that carries them re-checks when it ends. Not a chat and not a Review: style
 * and scope stay with request_review. docs/system/agent-orchestration.md has the why.
 *
 * The record belongs to the checkout and the PR (`.context/completion-check.json`),
 * not to a chat: a new tab or an archived worker does not reset the send-backs.
 * Every live chat in the checkout carries a copy for the Proof tab.
 */

export const COMPLETION_CHECK_STORE = '.context/completion-check.json';

/** A `checking` record older than this was cut off by a quit; a new PR sync starts it again. */
const STALE_CHECKING_MS = 15 * 60_000;
/** Newest capture pairs the checker looks at. */
const EVIDENCE_PAIRS = 3;

type CheckStore = Record<string, CompletionCheck>;

function readStore(worktreePath: string): CheckStore {
  try {
    const raw = JSON.parse(readFileSync(join(worktreePath, COMPLETION_CHECK_STORE), 'utf8')) as unknown;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as CheckStore) : {};
  } catch {
    return {};
  }
}

/** This checkout's record for this PR, whichever chat it was written from. */
export function readCheckoutCheck(worktreePath: string, prUrl: string): CompletionCheck | null {
  const key = prIdentity(prUrl);
  return key ? (readStore(worktreePath)[key] ?? null) : null;
}

/** The checkout's records: on disk by PR, and a copy on every live chat for the Proof tab. */
function writeCheck(worktreePath: string, workerId: string, record: CompletionCheck): void {
  const store = readStore(worktreePath);
  store[prIdentity(record.prUrl)] = record;
  const path = join(worktreePath, COMPLETION_CHECK_STORE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  const ids = new Set([workerId, ...threadsSharingWorktree(worktreePath).map((t) => t.id)]);
  for (const id of ids) {
    try {
      if (readThread(id)?.status !== 'archived') updateThread(id, { completionCheck: record });
    } catch {
      // a chat removed mid-check
    }
  }
}

/**
 * Apply a verdict. Met ends it. Not met goes back to the worker while send-backs
 * remain; after the last one it stops at `limit` for the person.
 */
export function nextCompletionCheck(
  prev: CompletionCheck,
  verdict: CompletionVerdict,
  at: string,
): { record: CompletionCheck; sendBack: string[] | null } {
  const base = { ...prev, sendBackLimit: COMPLETION_SEND_BACK_LIMIT, attempts: prev.attempts + 1, error: null, at };
  if (verdict.met) return { record: { ...base, status: 'met', misses: [] }, sendBack: null };
  if (prev.sendBacks >= COMPLETION_SEND_BACK_LIMIT) {
    return { record: { ...base, status: 'limit', misses: verdict.misses }, sendBack: null };
  }
  return {
    record: { ...base, status: 'sent_back', misses: verdict.misses, sendBacks: prev.sendBacks + 1, sentAt: at },
    sendBack: verdict.misses,
  };
}

/** A new PR (or a check a quit cut off) starts a check; the same PR does not. */
export function shouldStartCompletionCheck(
  prev: CompletionCheck | null | undefined,
  prUrl: string,
  nowMs: number,
): boolean {
  if (!prUrl.trim()) return false;
  if (!prev || !samePrIdentity(prev.prUrl, prUrl)) return true;
  return prev.status === 'checking' && nowMs - Date.parse(prev.at) > STALE_CHECKING_MS;
}

/**
 * Where the worker's correction turn is. `answered`: a user turn that starts
 * with the send-back ran (re-check when it ends). `pending`: still queued, or a
 * turn that was already running ended. `removed`: neither queued nor run, so the
 * person took it out. Any other message does not count.
 */
export function correctionState(
  thread: Pick<Thread, 'id' | 'messages' | 'queue'>,
  check: CompletionCheck | null | undefined,
): 'none' | 'pending' | 'answered' | 'removed' {
  if (!check || check.status !== 'sent_back' || check.workerThreadId !== thread.id) return 'none';
  const lead = check.sentLead?.trim();
  const sentAt = check.sentAt;
  if (!lead || !sentAt) return 'none';
  if ((thread.queue ?? []).some((q) => q.trim().startsWith(lead))) return 'pending';
  const ran = (thread.messages ?? []).some(
    (m) => m.role === 'user' && m.ts >= sentAt && m.text.trim().startsWith(lead),
  );
  return ran ? 'answered' : 'removed';
}

/** The chat that owns the PR in this checkout: never a Review tab or an orchestrator. */
export function completionWorker(chats: Thread[], from: Thread): Thread | null {
  const pool = chats.some((t) => t.id === from.id) ? chats : [from, ...chats];
  const eligible = pool.filter(
    (t) => t.status !== 'archived' && !isReviewChat(t) && !isOrchestratorThread(t),
  );
  const ownerId = from.prOwnerThreadId?.trim();
  return (
    (ownerId ? eligible.find((t) => t.id === ownerId) : undefined) ??
    eligible.find((t) => t.parentThreadId) ??
    eligible.find((t) => t.id === from.id) ??
    eligible[0] ??
    null
  );
}

/** A chat whose checkout can have a brief of its own (not the shared project folder). */
function briefCheckout(thread: Thread): boolean {
  if (!thread.worktreePath?.trim() || thread.status === 'archived') return false;
  if (isGlobalThread(thread) || isOrchestratorThread(thread) || isReviewChat(thread)) return false;
  if (isCowboyThread(thread) || isPrimaryCheckoutThread(thread)) return false;
  return Boolean(readTaskBrief(thread.worktreePath));
}

/**
 * A worker with a brief and no PR yet finished a turn: it may have run
 * `gh pr create`. Looking up the PR then (not only when the person has the
 * workspace open) is what lets a background PR get its check.
 */
export function needsPrDiscovery(thread: Thread): boolean {
  return !prIdentity(thread.prUrl) && briefCheckout(thread);
}

export interface CompletionCheckDeps {
  /** Queue a turn on the worker: never steer, never take the composer's staged files. */
  send: (threadId: string, prompt: string) => Promise<unknown>;
  run?: CompletionCheckRunner;
  diff?: (worker: Thread, prUrl: string, opts: { afterCorrection: boolean }) => Promise<string>;
  checker?: (worker: Thread, chats: Thread[]) => Promise<ReviewAgentRef>;
  /** The PR as GitHub has it now; null when it cannot be read. */
  livePr?: (worktreePath: string, prUrl: string) => Promise<LivePr | null>;
  now?: () => Date;
}

function captureFiles(worktreePath: string, pairs: EvidencePair[]) {
  const abs = (path: string | undefined) => (path ? join(worktreePath, path) : null);
  const captures = pairs.map((p) => ({ label: p.label, before: abs(p.before?.path), after: abs(p.after?.path) }));
  const images = captures.flatMap((c) => [c.before, c.after]).filter((p): p is string => Boolean(p));
  return { captures, images };
}

/**
 * Why a finished verdict must not be acted on: the PR closed, merged, or is a
 * different PR now, or (for a send-back) the worker chat is gone. Null when it may.
 */
async function staleVerdict(
  worker: Thread,
  prUrl: string,
  sendsBack: boolean,
  deps: CompletionCheckDeps,
): Promise<string | null> {
  const pr = await (deps.livePr ?? livePr)(worker.worktreePath, prUrl);
  if (!pr) return 'Could not confirm the PR is still open, so the verdict was not used.';
  if (!samePrIdentity(pr.url, prUrl)) return 'The checkout points at a different PR now, so the verdict was not used.';
  const state = normalizePrState(pr.state);
  if (state !== 'OPEN') return `The PR is ${state.toLowerCase() || 'not open'} now, so the verdict was not used.`;
  const live = readThread(worker.id);
  if (live?.prUrl && !samePrIdentity(live.prUrl, prUrl)) {
    return 'The worker is on a different PR now, so the verdict was not used.';
  }
  if (sendsBack && (!live || live.status === 'archived')) {
    return 'Not met, and the worker chat was archived, so the misses were not sent.';
  }
  return null;
}

/** Checkouts with a check in flight in this process. */
const inFlight = new Set<string>();

async function runCheck(
  worker: Thread,
  start: CompletionCheck,
  deps: CompletionCheckDeps,
): Promise<CompletionCheck | null> {
  const wt = worker.worktreePath;
  if (inFlight.has(wt)) return null;
  inFlight.add(wt);
  const nowIso = () => (deps.now?.() ?? new Date()).toISOString();
  const fail = (record: CompletionCheck, error: string) => {
    const failed: CompletionCheck = { ...record, status: 'error', error, at: nowIso() };
    writeCheck(wt, worker.id, failed);
    return failed;
  };
  try {
    const brief = readTaskBrief(wt);
    if (!brief) return null;
    const criteria = completionCriteria(brief);
    let record: CompletionCheck = { ...start, criteria: criteria.source };
    writeCheck(wt, worker.id, record);
    let verdict: CompletionVerdict | null;
    try {
      const checker = await (deps.checker ?? chooseChecker)(worker, threadsSharingWorktree(wt));
      record = { ...record, checker: agentKindLabel(checker.agent, checker.acpHarness) };
      if (!oneShot(checker)) {
        throw new Error(`The completion check runs on Claude Code or Codex; ${record.checker} has no read-only one-shot mode.`);
      }
      const diff = await (deps.diff ?? prDiff)(worker, start.prUrl, { afterCorrection: start.sendBacks > 0 });
      const { captures, images } = captureFiles(wt, await listEvidencePairs(wt, EVIDENCE_PAIRS));
      const prompt = completionCheckPrompt({ brief, criteria, diff, captures });
      const readDirs = images.length > 0 ? [join(wt, EVIDENCE_DIR)] : [];
      verdict = parseCompletionVerdict(await (deps.run ?? runOneShotCheck)({ checker, prompt, images, readDirs }));
      if (!verdict) throw new Error('The checker did not answer met or not met with a specific miss.');
    } catch (err) {
      return fail(record, errorText(err));
    }
    const next = nextCompletionCheck(record, verdict, nowIso());
    const stale = await staleVerdict(worker, start.prUrl, Boolean(next.sendBack), deps);
    if (stale) return fail({ ...record, misses: verdict.misses }, stale);
    if (!next.sendBack) {
      writeCheck(wt, worker.id, next.record);
      return next.record;
    }
    const prompt = sendBackPrompt(next.sendBack, next.record.sendBacks);
    const sent: CompletionCheck = { ...next.record, sentLead: prompt.split('\n')[0]!.trim() };
    try {
      await deps.send(worker.id, prompt);
    } catch (err) {
      return fail(sent, `Could not send the misses back: ${errorText(err)}`);
    }
    // Written after the send, so a turn that ends in between cannot read it as removed.
    writeCheck(wt, worker.id, sent);
    return sent;
  } finally {
    inFlight.delete(wt);
  }
}

/**
 * A PR was connected to `from`'s checkout. Starts the check when that
 * checkout has a brief and this PR has not been checked. Best-effort.
 */
export async function runCompletionCheckOnPr(
  from: Thread,
  prUrl: string,
  deps: CompletionCheckDeps,
): Promise<CompletionCheck | null> {
  // Any chat on the checkout may connect the PR (a Review tab too); the brief is the checkout's.
  if (!from.worktreePath?.trim() || isGlobalThread(from) || isCowboyThread(from) || isPrimaryCheckoutThread(from)) {
    return null;
  }
  if (!readTaskBrief(from.worktreePath)) return null;
  const worker = completionWorker(threadsSharingWorktree(from.worktreePath), from);
  if (!worker) return null;
  const now = deps.now?.() ?? new Date();
  const prev = readCheckoutCheck(from.worktreePath, prUrl);
  if (!shouldStartCompletionCheck(prev, prUrl, now.getTime())) return null;
  const at = now.toISOString();
  // A check a quit cut off resumes with its send-backs.
  const start: CompletionCheck = prev
    ? { ...prev, workerThreadId: worker.id, status: 'checking', at }
    : {
        prUrl,
        workerThreadId: worker.id,
        status: 'checking',
        misses: [],
        attempts: 0,
        sendBacks: 0,
        sendBackLimit: COMPLETION_SEND_BACK_LIMIT,
        at,
      };
  return runCheck(worker, start, deps);
}

/**
 * A turn finished on `threadId`. When it was the correction a send-back queued,
 * check again; when that correction was removed from the queue, stop there.
 */
export async function runCompletionRecheck(
  threadId: string,
  deps: CompletionCheckDeps,
): Promise<CompletionCheck | null> {
  const thread = readThread(threadId);
  if (!thread || thread.status === 'archived' || !thread.completionCheck?.prUrl) return null;
  const check = readCheckoutCheck(thread.worktreePath, thread.completionCheck.prUrl);
  const state = correctionState(thread, check);
  const at = (deps.now?.() ?? new Date()).toISOString();
  if (state === 'removed') {
    const removed: CompletionCheck = {
      ...check!,
      status: 'error',
      error: 'The correction turn was removed before it ran, so the PR was not checked again.',
      at,
    };
    writeCheck(thread.worktreePath, thread.id, removed);
    return removed;
  }
  if (state !== 'answered') return null;
  return runCheck(thread, { ...check!, status: 'checking', at }, deps);
}

type QueueSend = CompletionCheckDeps['send'];

/** Orchestrator hook: a PR connected to this chat's checkout. Never throws or blocks. */
export function completionCheckOnPr(threadId: string, prUrl: string, send: QueueSend): void {
  const from = readThread(threadId);
  if (from) void runCompletionCheckOnPr(from, prUrl, { send }).catch(() => undefined);
}

/**
 * Orchestrator hook: a turn finished cleanly on this chat. A worker with a brief
 * and no PR looks its PR up (`discoverPr` persists it, which starts the check);
 * otherwise a correction turn re-checks. Never throws or blocks.
 */
export function completionCheckAfterTurn(
  threadId: string,
  send: QueueSend,
  discoverPr: () => Promise<unknown>,
): void {
  void (async () => {
    const thread = readThread(threadId);
    if (thread && needsPrDiscovery(thread)) await discoverPr();
    else await runCompletionRecheck(threadId, { send });
  })().catch(() => undefined);
}
