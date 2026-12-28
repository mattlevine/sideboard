import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { allocateTeamSlug } from '../git/team-slugs.js';
import { createThreadWorktree, currentBranch, resolveDefaultBranch, resolveRepoRoot } from '../git/worktree.js';
import { copyConfiguredFiles } from '../hook/conductor.js';
import { worktreesRoot } from '../store/paths.js';
import { resolveNewThreadOptions } from '../store/thread-option-defaults.js';
import { createEmptyThread, listThreads, readThread, updateThread, writeThread } from '../store/thread-store.js';
import { ensureWorkspace } from '../store/workspaces.js';
import type { AgentKind, Thread } from '../types/thread.js';
import { awaitsWorktree, cloudLink, cloudLinks, patchCloudLink, type CloudLink, spendNote } from './cloud-led.js';

/**
 * A cloud chat whose worktree waits (docs/system/self-hosted-cloud.md §26.5,
 * C2): the chat is a record from the start, and the folder is made when the
 * person opens it or this Mac takes the work on. No setup script runs, so
 * nothing from a branch runs on the Mac without the person.
 */

/** The chat's record, with the folder its worktree will have. */
export async function recordCloudChat(input: { repoPath: string; branch: string; title: string; agent: AgentKind; id?: string }): Promise<Thread> {
  const repoPath = await resolveRepoRoot(input.repoPath);
  await ensureWorkspace(repoPath);
  const team = allocateTeamSlug(repoPath);
  const options = resolveNewThreadOptions({ agent: input.agent });
  const fresh = createEmptyThread({
    title: input.title,
    userSetTitle: true,
    sourceType: 'branch',
    sourceRef: input.branch || 'default',
    branchName: team.slug,
    worktreePath: join(worktreesRoot(repoPath), team.slug),
    repoPath,
    agent: input.agent,
    autonomy: options.autonomy,
    model: options.model,
    effort: options.effort,
    fast: options.fast,
    attachments: [],
    status: 'idle',
  });
  const thread = input.id ? { ...fresh, id: input.id } : fresh;
  writeThread(thread);
  return thread;
}

const building = new Map<string, Promise<void>>();

/** Make the worktree this chat's folder waits for. Nothing to do once it is there. */
export function buildCloudWorktree(threadId: string): Promise<void> {
  const thread = readThread(threadId);
  const pending = thread && Object.values(cloudLinks()).find((l) => l.pending?.worktreePath === thread.worktreePath)?.pending;
  if (!thread || !pending) return Promise.resolve();
  let run = building.get(pending.worktreePath);
  if (!run) building.set(pending.worktreePath, (run = build(thread.repoPath, pending).finally(() => building.delete(pending.worktreePath))));
  return run;
}

async function build(repoPath: string, pending: NonNullable<CloudLink['pending']>): Promise<void> {
  let { worktreePath } = pending;
  let branchName: string;
  if (existsSync(worktreePath)) {
    // Made, and the app stopped before it was recorded.
    branchName = await currentBranch(worktreePath);
  } else {
    const from = (sourceRef: string) => createThreadWorktree({ repoPath, sourceRef, slug: basename(pending.worktreePath) });
    // A branch only the cloud has so far: the worktree starts from the default branch.
    const fromDefault = async () => from(await resolveDefaultBranch(repoPath));
    ({ branchName, worktreePath } = await (pending.branch ? from(pending.branch).catch(fromDefault) : fromDefault()));
    copyConfiguredFiles(repoPath, worktreePath);
  }
  for (const thread of listThreads({ includeArchived: true })) {
    if (thread.worktreePath === pending.worktreePath) updateThread(thread.id, { branchName, worktreePath });
  }
  for (const [id, link] of Object.entries(cloudLinks())) {
    if (link.pending?.worktreePath === pending.worktreePath) patchCloudLink(id, { pending: undefined });
  }
}

/** A failed build is tried again this much later, or at the next open after it. */
const RETRY_MS = 60_000;
const failed = new Map<string, { at: number; why: string }>();

export type CloudChatOpen = {
  worktree: 'ready' | 'making' | 'failed';
  why?: string;
  /** Why the workspace's spend limit is not set yet (C11). */
  limit?: string | undefined;
  /** Messages typed here that the cloud does not have. */
  pending?: { opId: string; text: string; state: 'waiting' | 'stopping' | 'cancelling' | 'failed'; why?: string | undefined }[];
} | null;

/** The person has this chat open: what the pane says about it, and its worktree started if it waits. Null for a chat of this Mac. */
export function openCloudChat(threadId: string): CloudChatOpen {
  const thread = readThread(threadId);
  if (!thread) return null;
  const link = cloudLink(threadId);
  const pending = (link?.outgoing ?? []).flatMap((e): NonNullable<NonNullable<CloudChatOpen>['pending']> => {
    const state = e.state === 'failed' ? e.state : link?.drop?.includes(e.opId) ? 'cancelling' : link?.stop?.cancel.includes(e.opId) ? 'stopping' : e.state;
    return state === 'waiting' || state === 'stopping' || state === 'cancelling' || state === 'failed' ? [{ opId: e.opId, text: e.text, state, why: e.why }] : [];
  });
  const limit = link && spendNote(link.workspaceId);
  const open = (found: NonNullable<CloudChatOpen>): CloudChatOpen => ({ ...found, ...(pending.length > 0 ? { pending } : {}), ...(limit ? { limit } : {}) });
  if (!awaitsWorktree(thread.worktreePath)) return cloudLink(threadId) ? open({ worktree: 'ready' }) : null;
  const last = failed.get(thread.worktreePath);
  if (last && Date.now() - last.at < RETRY_MS) return open({ worktree: 'failed', why: last.why });
  failed.delete(thread.worktreePath);
  void buildCloudWorktree(threadId).catch((err) => failed.set(thread.worktreePath, { at: Date.now(), why: err instanceof Error ? err.message : String(err) }));
  return open({ worktree: 'making' });
}
