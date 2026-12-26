import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { visibleText } from '../cloud/mac-note-wire.js';
import { isPidAlive } from '../orchestrator/agent-pid.js';
import { appendMessage, listThreads } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import { quietGit } from './held-files.js';
import { addRestoredWorktree, workspaceSavePath, type Restored } from './held-restore.js';
import { withRepoGitLock } from './repo-git-lock.js';
import { ensureWorktreeSideboardIgnored } from './worktree-exclude.js';
import { applyWorktreeLeftovers, leftoversKept } from './worktree-leftovers.js';

/**
 * Making an archived workspace's folder again. It is marked while it runs, so
 * a quit part way leaves something known to be half made, never a folder taken
 * for a restored one (docs/system/self-hosted-cloud.md §25.9, C5).
 */

/** `checkout`: the folder is not to be trusted yet. `work`: it is, and saved work is going back. */
type Marker = { pid: number; threadId: string; phase: 'checkout' | 'work' };

type Chat = Pick<Thread, 'id' | 'repoPath' | 'worktreePath' | 'branchName'>;

/** A marker older than this is stale even if its process id is in use again. */
const STALE_MS = 60 * 60 * 1000;

const running = new Set<string>();

const markerPath = (chat: Chat) => `${workspaceSavePath(chat.repoPath, chat.branchName, chat.worktreePath)}.restoring`;

function readMarker(chat: Chat): Marker | null {
  try {
    return JSON.parse(readFileSync(markerPath(chat), 'utf8')) as Marker;
  } catch {
    // Unreadable, say cut off as it was written: the folder, if any, is not to be trusted.
    return existsSync(markerPath(chat)) ? { pid: 0, threadId: chat.id, phase: 'checkout' } : null;
  }
}

function mark(chat: Chat, phase: Marker['phase']): void {
  const at = markerPath(chat);
  mkdirSync(dirname(at), { recursive: true, mode: 0o700 });
  writeFileSync(at, JSON.stringify({ pid: process.pid, threadId: chat.id, phase } satisfies Marker), { mode: 0o600 });
}

/** Does this chat's folder need making, or finishing? */
export function restoreNeeded(chat: Chat): boolean {
  return !existsSync(chat.worktreePath) || existsSync(markerPath(chat));
}

/** Removes a folder a restore did not finish making, and git's note of it (locked while git was adding it). */
async function discardHalfMade(repoPath: string, dest: string): Promise<void> {
  const remove = ['worktree', 'remove', '--force', '--force', dest];
  const removed = (await quietGit(repoPath, remove)).ok;
  rmSync(dest, { recursive: true, force: true });
  if (!removed) await quietGit(repoPath, remove);
}

/** What a restore says. The names are the branch's, so they are shown and never sent to an agent. */
export function restoreNotes({ held, fromDefault, asStored }: Restored): string[] {
  const notes: string[] = [];
  if (held.length) {
    const names = held.map((p) => `\`${visibleText(p, 120).replaceAll('`', "'")}\``).join(', ');
    const kept = fromDefault
      ? 'No copies of this Mac’s files were saved for this workspace, so these files that run by themselves are as the default branch has them (left out where it has none)'
      : 'Kept this Mac’s versions of files that run by themselves';
    notes.push(`[restore] ${kept}: ${names}. The branch’s changes to them are held, not applied. Ask an agent here to show them before you accept any.`);
  }
  for (const [filter, count] of Object.entries(asStored)) {
    const files = count === 1 ? '1 file' : `${count} files`;
    notes.push(
      filter === 'lfs'
        ? `[restore] ${files} stored with Git LFS came back as pointers, not their contents: the branch’s .lfsconfig is not this Mac’s. Check it before you run git lfs pull.`
        : `[restore] The ${visibleText(filter, 60)} filter was left off, so ${files} it would rewrite are as git stores them.`,
    );
  }
  return notes;
}

/** Saved in the chat, so they are still there after a reload and the next turn. */
function note(chat: Chat, text: string): void {
  appendMessage(chat.id, { role: 'agent', origin: 'restore', text, ts: new Date().toISOString() });
}

/** Makes the folder again, or finishes making it after a quit. */
export async function restoreWorkspaceFolder(chat: Chat): Promise<void> {
  const dest = chat.worktreePath;
  const marker = readMarker(chat);
  const elsewhere = marker && marker.pid > 0 && marker.pid !== process.pid && isPidAlive(marker.pid) && Date.now() - statSync(markerPath(chat)).mtimeMs < STALE_MS;
  if (running.has(dest) || elsewhere) throw new Error('This workspace is already being restored');
  running.add(dest);
  try {
    if (marker?.phase !== 'work' || !existsSync(dest)) {
      mark(chat, 'checkout');
      const restored = await withRepoGitLock(chat.repoPath, async () => {
        // Only a marked folder is ever removed: it is one a restore was making.
        if (marker) await discardHalfMade(chat.repoPath, dest);
        return addRestoredWorktree(chat.repoPath, dest, chat.branchName);
      });
      await ensureWorktreeSideboardIgnored(dest);
      for (const text of restoreNotes(restored)) note(chat, text);
    }
    mark(chat, 'work');
    const back = await applyWorktreeLeftovers(chat.repoPath, dest, chat.branchName).catch(() => false);
    // The saved copy stays until it has gone back; say so instead of letting the person think it did.
    if (!back && leftoversKept(chat.repoPath, chat.branchName)) {
      note(chat, '[restore] Uncommitted work saved when this was archived could not be put back. It is kept, and is tried again the next time this workspace is restored.');
    }
    rmSync(markerPath(chat), { force: true });
  } catch (err) {
    // No folder, nothing half made. One that is there stays marked, and is made again next time.
    if (!existsSync(dest)) rmSync(markerPath(chat), { force: true });
    throw err;
  } finally {
    running.delete(dest);
  }
}

/** On start: finish each restore a quit cut off. One that fails stays marked, and Restore tries again. */
export async function finishInterruptedRestores(restore: (threadId: string) => Promise<unknown>): Promise<void> {
  for (const chat of listThreads({ includeArchived: true })) {
    if (chat.status !== 'archived' || readMarker(chat)?.threadId !== chat.id) continue;
    await restore(chat.id).catch(() => undefined);
  }
}
