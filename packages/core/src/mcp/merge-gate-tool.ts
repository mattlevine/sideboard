import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { resolvePrSelector } from '../git/worktree.js';
import { resolveNotifyCallerThread } from '../orchestrator/notify-orchestrator.js';
import { quotaContinuations, resolveOrchestratorAncestor } from '../orchestrator/orchestrator-ancestor.js';
import { isOrchestratorThread } from '../store/orchestrator-thread.js';
import { resolveProjectOutboundPolicy } from '../store/app-settings.js';
import { fetchMergePr, mergeGate, type MergeGateResult, type MergePr } from '../store/merge-gate.js';
import { findThreadByRef } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import { mcpJson } from './issue-list.js';

/**
 * The chats whose "merge" covers this one, nearest first: the chats above it
 * (its orchestrator, and that one's), and each orchestrator's quota
 * continuations. A continuation is the same orchestrator, and the person
 * keeps typing there (`resolveOrchestratorAncestor` names the live one).
 */
export function chatAncestors(
  thread: Pick<Thread, 'id' | 'parentThreadId' | 'sourceType' | 'repoPath' | 'subOrchestrator'>,
  find: (id: string) => Thread | null = findThreadByRef,
): string[] {
  const parents: string[] = [];
  let parent = thread.parentThreadId?.trim() || null;
  while (parent && !parents.includes(parent) && parent !== thread.id && parents.length < 8) {
    parents.push(parent);
    parent = find(parent)?.parentThreadId?.trim() || null;
  }
  const out = new Set(parents);
  const owner = resolveOrchestratorAncestor(thread, find);
  if (owner.ok || owner.reason === 'archived') out.add(owner.orchestrator.id);
  for (const id of parents) {
    const node = find(id);
    if (node && isOrchestratorThread(node)) for (const c of quotaContinuations(node, find)) out.add(c.id);
  }
  out.delete(thread.id);
  return [...out];
}

/** The PR number in a selector (a PR URL or a bare number), or null for a branch name. */
function prNumberOf(selector: string | null): number | null {
  const m = /\/pulls?\/(\d+)/.exec(selector ?? '') ?? /^#?(\d+)$/.exec(selector?.trim() ?? '');
  return m ? Number(m[1]) : null;
}

/**
 * The `merge_gate` call for one chat: the project's merge setting, the
 * person's requests, and the PR as the forge reports it now. `fetchPr` is a
 * test seam.
 */
export async function runMergeGate(
  thread: Thread,
  opts: {
    pr?: number;
    fetchPr?: (cwd: string, selector: string) => Promise<MergePr | null>;
    home?: string;
    now?: Date;
  } = {},
): Promise<MergeGateResult & { pr: number }> {
  const cwd = thread.worktreePath?.trim();
  if (!cwd) throw new Error('merge_gate runs in a worktree chat.');
  const own = resolvePrSelector(thread);
  const selector = opts.pr ? String(opts.pr) : own;
  if (!selector) throw new Error('No pull request linked to this chat. Pass pr.');
  const pr = await (opts.fetchPr ?? fetchMergePr)(cwd, selector);
  if (!pr) throw new Error(`Could not read PR ${selector} from the forge. Do not merge; try merge_gate again.`);
  const policy = resolveProjectOutboundPolicy('merge', thread.repoPath);
  const result = mergeGate({
    policy,
    // Only Ask reads grants, so only Ask needs the orchestrator chain.
    chat: {
      id: thread.id,
      repoPath: thread.repoPath ?? null,
      ancestors: policy === 'ask' ? chatAncestors(thread) : [],
      // With no pr, the PR read is this chat's own. Otherwise compare with its linked PR.
      ownPr: opts.pr ? prNumberOf(own) : pr.number,
    },
    pr,
    worktreePath: cwd,
    home: opts.home,
    now: opts.now,
  });
  return { ...result, pr: pr.number };
}

const NEXT: Record<MergeGateResult['action'], string> = {
  merge: 'Merge now, the way the merge request said.',
  refuse: 'Do not merge. Tell the person why in one line.',
  ask: 'Do not merge. Call ask_user with askUser exactly as returned, then stop. When the person answers, call merge_gate again.',
};

export function registerMergeGateTool(server: McpServer): void {
  server.tool(
    'merge_gate',
    'Call right before merging a pull request, on any forge. Applies the project\'s merge setting. action=merge: merge. action=ask: call ask_user with askUser exactly, then stop. action=refuse: do not merge.',
    {
      pr: z.number().int().positive().optional().describe("PR number. Omit for this chat's PR."),
    },
    async ({ pr }) => {
      try {
        const result = await runMergeGate(resolveNotifyCallerThread(), { pr });
        return mcpJson({ ...result, next: NEXT[result.action] });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return mcpJson({ action: 'refuse', reason: message, next: NEXT.refuse }, true);
      }
    },
  );
}
