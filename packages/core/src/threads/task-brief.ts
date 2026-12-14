import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { REVIEW_TAB_TITLE } from '../review/review-write-gate.js';
import { CONTEXT_BRIEF_PATH } from '../review/request-review.js';
import { isOrchestratorThread } from '../store/global-workspace.js';
import { isCowboyThread, isPrimaryCheckoutThread } from './cowboy.js';
import type { Thread } from '../types/thread.js';

/**
 * Sideboard keeps an orchestrator's first send to a workspace as that task's
 * brief, in `.context/brief.md` (worktree scratch, git-excluded). request_review
 * attaches it, and a fork, a continuation, or a later orchestrator reads it
 * there. The worker is not asked to save it.
 *
 * Only the first user turn of a chat an orchestrator opened (it has a parent),
 * in its own isolated worktree: never a cowboy chat or any chat on the project
 * folder (other work shares that checkout), never an orchestration chat or a
 * Review tab, and never over a brief that is already there (a second chat on
 * the same checkout keeps the first brief).
 */
export function taskBriefToSave(
  thread: Pick<
    Thread,
    'parentThreadId' | 'worktreePath' | 'title' | 'messages' | 'sourceType' | 'repoPath'
  > &
    Partial<Pick<Thread, 'cowboy'>>,
  prompt: string,
): { path: string; text: string } | null {
  const text = prompt.trim();
  if (!text || !thread.parentThreadId?.trim() || !thread.worktreePath?.trim()) return null;
  if (isOrchestratorThread(thread) || thread.title?.trim() === REVIEW_TAB_TITLE) return null;
  if (isCowboyThread(thread) || isPrimaryCheckoutThread(thread)) return null;
  const userTurns = (thread.messages ?? []).filter(
    (m) => m.role === 'user' && m.origin !== 'continue' && m.text?.trim(),
  ).length;
  if (userTurns > 1) return null;
  const path = join(thread.worktreePath, CONTEXT_BRIEF_PATH);
  if (existsSync(path) && readFileSync(path, 'utf8').trim()) return null;
  return { path, text: `${text}\n` };
}

/** Write the brief when {@link taskBriefToSave} says this turn is one. Best-effort. */
export function saveTaskBrief(
  thread: Parameters<typeof taskBriefToSave>[0],
  prompt: string,
): boolean {
  try {
    const brief = taskBriefToSave(thread, prompt);
    if (!brief) return false;
    mkdirSync(dirname(brief.path), { recursive: true });
    writeFileSync(brief.path, brief.text, 'utf8');
    return true;
  } catch {
    return false;
  }
}
