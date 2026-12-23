import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { prIdentity } from '../board/attention.js';
import { readThread, updateThread } from '../store/thread-store.js';
import { threadsSharingWorktree } from '../threads/chat-tabs.js';
import type { CompletionCheck } from '../types/completion-check.js';

/**
 * The completion check's record. It belongs to the checkout and the PR
 * (`.context/completion-check.json`), and every live chat in the checkout
 * carries a copy for the Proof tab and Needs you.
 */
export const COMPLETION_CHECK_STORE = '.context/completion-check.json';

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

/** The checkout's records: on disk by PR, and a copy on every live chat. */
export function writeCheck(worktreePath: string, workerId: string, record: CompletionCheck): void {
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
 * The person sent a turn to the worker of a `limit` verdict: they have it now,
 * so its Needs you row ends. The verdict stays on Proof. Only the person's send
 * paths call this (`person-send.ts`), never an agent's. Never throws.
 */
export function answerCompletionLimit(threadId: string, now: Date = new Date()): void {
  try {
    const thread = readThread(threadId);
    const shown = thread?.completionCheck;
    if (!thread || !shown?.prUrl || shown.workerThreadId !== threadId) return;
    const check = readCheckoutCheck(thread.worktreePath, shown.prUrl) ?? shown;
    if (check.status !== 'limit' || check.answeredAt) return;
    writeCheck(thread.worktreePath, threadId, { ...check, answeredAt: now.toISOString() });
  } catch {
    // never block the person's send
  }
}
