import { listThreads, readThread, updateThread } from '../store/thread-store.js';
import { lastErrorOnArchive } from '../orchestrator/stop-reason.js';
import type { Thread } from '../types/thread.js';
import { existsSync } from 'node:fs';
import { deleteLeftoversStore, leftoverStorePath, saveLeftoversToStore, restoreLeftoversFromStore, type LeftoverSave } from '../mirror/leftovers.js';
import { deleteSavedHeld, saveHeld } from './held-restore.js';
import { git } from './run.js';
import { removeWorktree } from './worktree.js';

/**
 * Before the mirror, archiving kept uncommitted work as hidden commits on this
 * ref prefix in the person's repository, where `git log --all` shows them and
 * `git push --mirror` publishes them. It now keeps it in a store of Sideboard's
 * (`mirror/leftovers.ts`). Refs an older version left behind still restore and
 * are removed when their chat is deleted.
 */
export const LEGACY_LEFTOVER_REF_PREFIX = 'refs/sideboard/leftovers/';

export type LeftoverSaveResult = LeftoverSave;

export function legacyLeftoverRefName(branch: string): string {
  const safe = branch.trim().replace(/[^A-Za-z0-9._/-]+/g, '-') || 'branch';
  return `${LEGACY_LEFTOVER_REF_PREFIX}${safe}`;
}

/**
 * Save a dirty worktree (tracked edits and untracked files, not ignored files)
 * before the folder is removed. `saved` is false when there is nothing to
 * save. `ok: false` means the save failed and the caller must leave the
 * checkout in place. Nothing is added to the repository: no object, no ref.
 */
export async function saveWorktreeLeftovers(
  repoPath: string,
  worktreePath: string,
  branch: string,
): Promise<LeftoverSaveResult> {
  const status = await git(['status', '--porcelain'], worktreePath, { reject: false });
  if (status.exitCode !== 0) {
    const text = (status.stderr || status.stdout).trim();
    return { ok: false, error: text || 'git status failed' };
  }
  // Nothing to keep. A copy an earlier archive made stays: a restore that could not use it must not lose it here.
  if (!status.stdout.trim()) return { ok: true, saved: false };
  return saveLeftoversToStore(repoPath, worktreePath, branch);
}

/** Is there saved work for this branch that has not been put back? */
export function leftoversKept(repoPath: string, branch: string): boolean {
  return existsSync(leftoverStorePath(repoPath, branch));
}

/**
 * Put saved work back as uncommitted files, then drop the copy. Returns false
 * when there is none or it does not apply cleanly.
 */
export async function applyWorktreeLeftovers(
  repoPath: string,
  worktreePath: string,
  branch: string,
): Promise<boolean> {
  if (await restoreLeftoversFromStore(repoPath, worktreePath, branch)) return true;
  return applyLegacyLeftovers(repoPath, worktreePath, branch);
}

async function applyLegacyLeftovers(repoPath: string, worktreePath: string, branch: string): Promise<boolean> {
  const ref = legacyLeftoverRefName(branch);
  const shown = await git(['rev-parse', '--verify', '--quiet', ref], repoPath, { reject: false });
  const sha = shown.stdout.trim();
  if (shown.exitCode !== 0 || !sha) return false;
  const restored = await git(['restore', '--source', sha, '--worktree', '--', '.'], worktreePath, {
    reject: false,
  });
  if (restored.exitCode !== 0) return false;
  await git(['update-ref', '-d', ref], repoPath, { reject: false });
  return true;
}

/** Drop every saved copy of a branch: uncommitted work, an older version's ref, and this Mac's held files. */
export async function deleteWorktreeLeftovers(repoPath: string, branch: string): Promise<void> {
  deleteSavedHeld(repoPath, branch);
  await deleteLeftoversStore(repoPath, branch);
  await git(['update-ref', '-d', legacyLeftoverRefName(branch)], repoPath, { reject: false });
}

/** Does another chat, archived or not, use this chat's branch? */
function branchInUse(chat: Pick<Thread, 'id' | 'repoPath' | 'branchName'>): boolean {
  return listThreads({ includeArchived: true }).some((t) => t.id !== chat.id && t.repoPath === chat.repoPath && t.branchName === chat.branchName);
}

/**
 * A chat is going, by History Delete or cleanup. What was saved for its branch
 * goes with it, unless another chat still uses that branch.
 */
export async function dropSavedCopies(chat: Pick<Thread, 'id' | 'repoPath' | 'branchName'>): Promise<void> {
  if (!branchInUse(chat)) await deleteWorktreeLeftovers(chat.repoPath, chat.branchName);
}

/** Archive the thread and drop follow-ups so a later poll cannot send them. */
export function archiveClearingFollowUps(id: string): Thread {
  const archived = updateThread(id, { status: 'archived', lastError: lastErrorOnArchive(readThread(id)), stop: null });
  if ((archived.followUps?.length ?? 0) === 0) return archived;
  return updateThread(archived.id, { followUps: [] });
}

/** Save dirty files, then remove the checkout. Throws when the snapshot fails. */
export async function removeWorktreeSavingLeftovers(
  thread: Pick<Thread, 'repoPath' | 'worktreePath' | 'branchName'>,
): Promise<void> {
  const saved = await saveWorktreeLeftovers(thread.repoPath, thread.worktreePath, thread.branchName);
  if (!saved.ok) throw new Error(`Could not save uncommitted files: ${saved.error}`);
  await saveHeld(thread.repoPath, thread.worktreePath, thread.branchName);
  await removeWorktree(thread.repoPath, thread.worktreePath);
}

/** Delete the checkout. The branch and the saved copies go only when this is the last chat on the branch. */
export async function removeWorktreeDroppingLeftovers(
  thread: Pick<Thread, 'id' | 'repoPath' | 'worktreePath' | 'branchName'>,
  deleteBranch?: string,
): Promise<void> {
  // A branch another chat needs is kept, and its unpushed commits with it.
  await removeWorktree(thread.repoPath, thread.worktreePath, { deleteBranch: branchInUse(thread) ? undefined : deleteBranch });
  await dropSavedCopies(thread).catch(() => undefined);
}
