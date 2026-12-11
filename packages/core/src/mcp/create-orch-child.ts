import { getOrchestrator } from '../orchestrator/orchestrator.js';
import { workspaceAgentChatSummaries } from '../threads/chat-tabs.js';
import { normalizeWorktreePath, normalizeWorkspaceTags } from '../git/worktree-labels.js';
import { maxOrchThreads } from '../store/app-settings.js';
import { isOrchestratorThread } from '../store/global-workspace.js';
import type { AcpHarnessId, AgentKind, Thread, ThreadAttachment } from '../types/thread.js';
import {
  orchCreateThreadAgentNote,
  resolveOrchCreateThreadOptions,
  type ResolveNewThreadOptions,
} from './create-thread-agent.js';

/** Hard ceiling so a stuck create_workspace cannot pin the MCP stdio server forever. */
const CREATE_THREAD_TIMEOUT_MS = 90_000;

type OrchChildSlot = Pick<Thread, 'parentThreadId' | 'worktreePath' | 'sourceType' | 'repoPath'>;

/**
 * Child workspaces this orchestration chat already created.
 * Chats that share a checkout (`fork_chat`) count once. Orchestration-tab
 * forks are not workspaces.
 */
export function orchChildWorkspaceCount(threads: readonly OrchChildSlot[], parentId: string): number {
  const seen = new Set<string>();
  let unpathed = 0;
  for (const thread of threads) {
    if (thread.parentThreadId !== parentId) continue;
    if (isOrchestratorThread(thread)) continue;
    const raw = thread.worktreePath?.trim();
    if (!raw) {
      unpathed += 1;
      continue;
    }
    seen.add(normalizeWorktreePath(raw));
  }
  return seen.size + unpathed;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export type CreateOrchThreadArgs = {
  sourceType: 'branch' | 'pr' | 'ticket';
  sourceRef: string;
  repoPath: string;
  title?: string;
  agent?: AgentKind;
  acpHarness?: AcpHarnessId;
  model?: string | null;
  cowboy?: boolean;
  parentChatId?: string;
  parentThreadId?: string;
  attachments?: ThreadAttachment[];
  tags?: string[] | string;
};

export async function createOrchChildThread(
  orch: ReturnType<typeof getOrchestrator>,
  args: CreateOrchThreadArgs,
  resolveNewThreadOptions: ResolveNewThreadOptions,
  /** The calling orchestrator (env id, or an outside chat's orchestrator). Defaults to the env. */
  callerOrchestratorId: string | undefined = process.env.SIDEBOARD_ORCHESTRATOR_THREAD_ID,
): Promise<{ ok: true; text: string } | { ok: false; text: string }> {
  const envParentId = callerOrchestratorId?.trim() || '';
  let parentId = args.parentChatId?.trim() || args.parentThreadId?.trim() || '';
  let parent = parentId ? orch.getThread(parentId) : null;
  let parentCorrectedFrom: string | undefined;

  if (envParentId) {
    const envParent = orch.getThread(envParentId);
    if (envParent) {
      if (parentId && parentId !== envParentId) parentCorrectedFrom = parentId;
      else if (!parentId) parentCorrectedFrom = undefined;
      parentId = envParentId;
      parent = envParent;
    }
  }
  // Only an orchestrator owns workspaces; a worktree chat id here would make
  // a reporting line nothing reads (no cap, no wake target).
  let parentNotOrchestrator = false;
  if (parentId && parent && (!isOrchestratorThread(parent) || parent.status === 'archived')) {
    parentNotOrchestrator = true;
    parent = null;
  }
  if (parentId && !parent) {
    parentCorrectedFrom = parentId;
    parentId = '';
    parent = null;
  }
  if (parentId) {
    const cap = maxOrchThreads();
    const used = orchChildWorkspaceCount(orch.getThreads(false), parentId);
    if (used >= cap) {
      return {
        ok: false,
        text: `Workspace cap (${cap}) reached for this orchestration session. Raise it in Settings → Advanced → Max orchestration threads.`,
      };
    }
  }
  const opts = resolveOrchCreateThreadOptions({
    requestedAgent: args.agent,
    requestedModel: args.model,
    parentAgent: parent?.agent,
    resolveNewThreadOptions,
  });
  const agentNote = orchCreateThreadAgentNote(opts);
  try {
    const priorIds = new Set(orch.getThreads(false).map((t) => t.id));
    const thread = await withTimeout(
      orch.createThread({
        sourceType: args.sourceType,
        sourceRef: args.sourceRef,
        agent: opts.agent,
        ...(opts.agent === 'acp' ? { acpHarness: args.acpHarness } : {}),
        model: opts.model,
        effort: opts.effort,
        fast: opts.fast,
        autonomy: opts.autonomy,
        repoPath: args.repoPath,
        title: args.title,
        parentThreadId: parentId || null,
        cowboy: args.cowboy || undefined,
        attachments: args.attachments,
        tags: args.tags === undefined ? undefined : normalizeWorkspaceTags(args.tags),
      }),
      CREATE_THREAD_TIMEOUT_MS,
      'create_workspace',
    );
    const alreadyStarted = priorIds.has(thread.id);
    const parentNote = parentCorrectedFrom
      ? parentNotOrchestrator
        ? `Ignored parentChatId ${parentCorrectedFrom}: not a live orchestrator; created without parent`
        : parentId
        ? `Ignored unknown/stale parentThreadId ${parentCorrectedFrom}; nested under ${parentId}`
        : `Ignored unknown/stale parentThreadId ${parentCorrectedFrom}; created without parent`
      : undefined;
    return {
      ok: true,
      text: JSON.stringify({
        id: thread.id,
        title: thread.title,
        branchName: thread.branchName,
        worktreePath: thread.worktreePath,
        agent: thread.agent,
        ...(thread.acpHarness ? { acpHarness: thread.acpHarness } : {}),
        model: thread.model,
        status: thread.status,
        cowboy: Boolean(thread.cowboy),
        link: `sideboard://chat/${thread.id}`,
        parentChatId: thread.parentThreadId,
        parentThreadId: thread.parentThreadId,
        tags: thread.tags ?? [],
        chats: workspaceAgentChatSummaries(thread.worktreePath),
        ...(alreadyStarted ? { alreadyStarted: true } : {}),
        ...(opts.coercedFrom ? { agentCoercedFrom: opts.coercedFrom } : {}),
        ...(opts.ignoredAgent ? { agentIgnored: opts.ignoredAgent } : {}),
        ...(agentNote ? { note: agentNote } : {}),
        ...(parentCorrectedFrom ? { parentCorrectedFrom, parentNote } : {}),
      }),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, text: `create_workspace failed: ${message}` };
  }
}
