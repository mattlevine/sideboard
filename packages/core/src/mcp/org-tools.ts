import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  fleetOwnerOf,
  orchestratorDisplayName,
  type FleetOrchestrator,
} from '../orchestrator/fleet.js';
import {
  buildOrgTree,
  createOrchestratorBlockedReason,
  findOrgNode,
  flattenOrgTree,
  isOrgOrchestratorThread,
  MAX_ORCHESTRATOR_DEPTH,
  MAX_ORCHESTRATORS_PER_ROOT,
  type OrgTreeNode,
} from '../orchestrator/org-tree.js';
import { resolveOrchestratorAncestor } from '../orchestrator/orchestrator-ancestor.js';
import { PEER_NOTE_MAX_CHARS, sendPeerNote, type PeerNoteResult } from '../orchestrator/peer-notes.js';
import { isOrchestratorThread } from '../store/orchestrator-thread.js';
import type { Thread } from '../types/thread.js';
import { buildUnownedWorkspaces } from '../orchestrator/fleet.js';
import { attachSideboardCard } from './cards/index.js';
import { mcpJson } from './issue-list.js';

export type OrgToolDeps = {
  getThread(id: string): Thread | null | undefined;
  getThreads(includeArchived: boolean): Thread[];
  /**
   * The calling orchestrator: `SIDEBOARD_ORCHESTRATOR_THREAD_ID` in a Sideboard
   * chat, or the orchestrator an outside chat runs (mcp/outside-orchestrator.ts).
   * Wins over an argument id. Read per call: an outside chat can take one on.
   */
  callerId?: string;
  /** No Sideboard chat called (mcp/cards): list_org adds unowned workspaces and the fleet card. */
  outside?: boolean;
  note?(input: { fromId: string | undefined; to: string; message: string }): PeerNoteResult | Promise<PeerNoteResult>;
  createChat(opts: { title?: string; sourceRef: string; parentThreadId: string; subOrchestrator: true }): Thread;
  send?(id: string, prompt: string): Promise<unknown>;
};

export type CreateOrchestratorArgs = {
  goal: string;
  title?: string;
  prompt?: string;
  parentChatId?: string;
  parentThreadId?: string;
};

/**
 * Create a sub-orchestrator (orchestration chat) that reports to the calling
 * orchestrator. Parent binding matches create_workspace: the env id wins over
 * a hallucinated argument. With neither, there is no orchestrator to report to.
 */
export async function createOrchestratorChat(
  deps: Pick<OrgToolDeps, 'getThread' | 'getThreads' | 'callerId' | 'createChat' | 'send'>,
  args: CreateOrchestratorArgs,
): Promise<{ ok: true; text: string } | { ok: false; text: string }> {
  const goal = args.goal?.trim();
  if (!goal) return { ok: false, text: 'create_orchestrator needs a goal.' };
  const argParentId = args.parentChatId?.trim() || args.parentThreadId?.trim() || '';
  const envParentId = deps.callerId?.trim() || '';
  let parent: Thread | null = null;
  let parentCorrectedFrom: string | undefined;
  if (envParentId) {
    parent = deps.getThread(envParentId) ?? null;
    if (parent && argParentId && argParentId !== envParentId) parentCorrectedFrom = argParentId;
  }
  if (!parent && argParentId) parent = deps.getThread(argParentId) ?? null;
  if (!parent) {
    return {
      ok: false,
      text: 'create_orchestrator: no calling orchestrator. Only an orchestrator can create a sub-orchestrator.',
    };
  }
  if (!isOrgOrchestratorThread(parent) || parent.status === 'archived') {
    return {
      ok: false,
      text: `create_orchestrator: ${parent.id} is not a live orchestrator. Only orchestrators can create orchestrators. Workspaces cannot.`,
    };
  }
  const roots = buildOrgTree(deps.getThreads(true));
  const blocked = createOrchestratorBlockedReason(roots, parent.id);
  if (blocked) return { ok: false, text: blocked };
  const parentNode = findOrgNode(roots, parent.id);
  const created = deps.createChat({
    title: args.title?.trim() || undefined,
    sourceRef: goal,
    parentThreadId: parent.id,
    subOrchestrator: true,
  });
  const prompt = args.prompt?.trim();
  let started = false;
  if (prompt && deps.send) {
    await deps.send(created.id, prompt);
    started = true;
  }
  return {
    ok: true,
    text: JSON.stringify({
      id: created.id,
      title: created.title,
      name: orchestratorDisplayName(created),
      goal,
      link: `sideboard://chat/${created.id}`,
      parentChatId: parent.id,
      reportsTo: orchestratorDisplayName(parent),
      depth: (parentNode?.depth ?? 0) + 1,
      started,
      ...(parentCorrectedFrom
        ? { parentCorrectedFrom, parentNote: `Ignored parentChatId ${parentCorrectedFrom}; the orchestrator reports to ${parent.id}.` }
        : {}),
      ...(started ? {} : { next: 'send_to_chat this orchestrator its first brief, then wait_for_turn.' }),
    }),
  };
}

type FleetJson = {
  id: string;
  name: string;
  title: string;
  goal: string;
  status: string;
  urgency: string;
  blockedReason?: string;
  /** This is the calling orchestrator. */
  you?: true;
  /** Sub-orchestrators only: the orchestrator it reports to (tip id), and its level (1 = under a top-level one). */
  reportsTo?: string;
  depth?: number;
  pendingNotes?: number;
  link: string;
  continuedChain?: string[];
  rollup: FleetOrchestrator['rollup'] & { orchestrators?: number };
  workspaces?: Array<{
    id: string;
    title: string;
    status: string;
    urgency: string;
    blockedReason?: string;
    chats: number;
    link: string;
  }>;
};

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** A fleet entry, or an org-tree node (sub-orchestrators carry parentId + depth). */
type FleetJsonInput = FleetOrchestrator | (Omit<OrgTreeNode, 'orchestrators'> & Partial<Pick<OrgTreeNode, 'orchestrators'>>);

export function fleetJson(
  fleet: readonly FleetJsonInput[],
  opts?: { includeWorkspaces?: boolean; callerId?: string },
): FleetJson[] {
  const withWs = opts?.includeWorkspaces !== false;
  const callerId = opts?.callerId?.trim();
  return fleet.map((n) => ({
    id: n.id,
    name: orchestratorDisplayName(n),
    title: n.title,
    goal: clip(n.goal, 160),
    status: n.status,
    urgency: n.urgency,
    ...(n.blockedReason ? { blockedReason: clip(n.blockedReason, 200) } : {}),
    ...(callerId && n.chainIds.includes(callerId) ? { you: true as const } : {}),
    ...('parentId' in n && n.parentId ? { reportsTo: n.parentId, depth: n.depth } : {}),
    ...(n.pendingNotes ? { pendingNotes: n.pendingNotes } : {}),
    ...(n.runFrom ? { runFrom: n.runFrom } : {}),
    ...(n.held ? { held: n.held } : {}),
    link: `sideboard://chat/${n.id}`,
    ...(n.chainIds.length > 1 ? { continuedChain: n.chainIds } : {}),
    rollup: {
      workspaces: n.rollup.workspaces,
      blocked: n.rollup.blocked,
      running: n.rollup.running,
      idle: n.rollup.idle,
      urgency: n.rollup.urgency,
      ...('orchestrators' in n.rollup && n.rollup.orchestrators ? { orchestrators: n.rollup.orchestrators } : {}),
    },
    ...(withWs
      ? {
          workspaces: n.workspaces.map((w) => ({
            id: w.id,
            title: w.title,
            status: w.status,
            urgency: w.urgency,
            ...(w.blockedReason ? { blockedReason: clip(w.blockedReason, 200) } : {}),
            chats: w.chatIds.length,
            link: `sideboard://chat/${w.id}`,
          })),
        }
      : {}),
  }));
}

/** Workspaces no orchestrator owns, in `fleetJson`'s workspace shape plus the project folder name. */
export function unownedWorkspacesJson(threads: readonly Thread[]) {
  return buildUnownedWorkspaces(threads).map((w) => ({
    id: w.id,
    title: w.title,
    status: w.status,
    urgency: w.urgency,
    ...(w.blockedReason ? { blockedReason: clip(w.blockedReason, 200) } : {}),
    chats: w.chatIds.length,
    repo: w.repoPath.split(/[\\/]/).filter(Boolean).pop() ?? '',
    link: `sideboard://chat/${w.id}`,
  }));
}

/**
 * `ownedBy` for a send_to_chat result: the orchestrator that owns `targetId`
 * when that is not the caller (a peer's workspace, or a peer orchestrator
 * itself). Null when the caller owns it (its own sub-orchestrators and their
 * workspaces included), nobody does, or the caller is unknown.
 */
export function sendToChatOwnedBy(
  threads: readonly Thread[],
  callerId: string | undefined,
  targetId: string,
): { id: string; title: string } | null {
  const caller = callerId?.trim();
  if (!caller) return null;
  const roots = buildOrgTree(threads);
  const owner = fleetOwnerOf(flattenOrgTree(roots), targetId) as OrgTreeNode | null;
  if (!owner) return null;
  for (let node: OrgTreeNode | null = owner; node; node = node.parentId ? findOrgNode(roots, node.parentId) : null) {
    if (node.chainIds.includes(caller)) return null;
  }
  return { id: owner.id, title: orchestratorDisplayName(owner) };
}

/**
 * `ownedBy` for a caller that is no orchestrator (an outside chat in
 * view-and-steer mode): whichever orchestrator owns `targetId`, if any.
 */
export function chatOwnedByOrchestrator(
  threads: readonly Thread[],
  targetId: string,
): { id: string; title: string } | null {
  const owner = fleetOwnerOf(flattenOrgTree(buildOrgTree(threads)), targetId) as OrgTreeNode | null;
  // Messaging an orchestrator itself is not someone else's workspace.
  if (!owner || owner.chainIds.includes(targetId)) return null;
  return { id: owner.id, title: orchestratorDisplayName(owner) };
}

/**
 * The `ownedBy` and `ownedByNote` a send_to_chat result carries: the chat's
 * owner when that is not the caller (`sendToChatOwnedBy`), or for an outside
 * chat steering with no orchestrator, whichever orchestrator owns it. Empty
 * when nobody else owns it.
 */
export function sendToChatOwnership(
  threads: readonly Thread[],
  callerId: string | undefined,
  outside: boolean,
  targetId: string,
): { ownedBy?: { id: string; title: string }; ownedByNote?: string } {
  const ownedBy = callerId ? sendToChatOwnedBy(threads, callerId, targetId) : outside ? chatOwnedByOrchestrator(threads, targetId) : null;
  if (!ownedBy) return {};
  const ownedByNote = callerId
    ? `This chat belongs to ${ownedBy.title}. Next time leave its owner a note (note_orchestrator) unless the user asked you to act on it.`
    : `This chat belongs to ${ownedBy.title}, which may also be steering it. Tell the person, and send it only what they asked for.`;
  return { ownedBy, ownedByNote };
}

/**
 * Take over a checkout whose orchestrator is archived: the live orchestrator
 * that sends to it becomes its owner (`parentThreadId`), along with the other
 * chats in that checkout under the same parent. Its turn reports, list_org,
 * and the person's merge grants (`store/merge-gate.ts`) then follow the
 * orchestrator driving it. A chat with a live owner, or none, stays as it is.
 * Returns the archived orchestrator it was taken from.
 */
export function takeOverFromArchived(
  threads: readonly Thread[],
  callerId: string | undefined,
  targetId: string,
  update: (id: string, patch: { parentThreadId: string }) => void,
): { id: string; title: string } | null {
  const byId = new Map(threads.map((t) => [t.id, t]));
  const caller = byId.get(callerId?.trim() ?? '');
  const target = byId.get(targetId);
  if (!caller || !target || caller.id === target.id) return null;
  if (caller.status === 'archived' || target.status === 'archived') return null;
  if (!isOrchestratorThread(caller) || isOrchestratorThread(target)) return null;
  const owner = resolveOrchestratorAncestor(target, (id) => byId.get(id) ?? null);
  if (owner.ok || owner.reason !== 'archived') return null;
  const checkout = target.worktreePath?.trim();
  const parent = target.parentThreadId;
  for (const t of threads) {
    const sameCheckout = Boolean(checkout) && t.worktreePath?.trim() === checkout && t.parentThreadId === parent;
    if ((t.id === target.id || sameCheckout) && t.status !== 'archived' && !isOrchestratorThread(t)) {
      update(t.id, { parentThreadId: caller.id });
    }
  }
  return { id: owner.orchestrator.id, title: orchestratorDisplayName(owner.orchestrator) };
}

/** Orchestration-profile only: list_org, note_orchestrator, create_orchestrator. Worktree agents never get these. */
export function registerOrgTools(server: McpServer, deps: OrgToolDeps): void {
  const listOrg = server.tool(
    'list_org',
    `The whole fleet in one call: every orchestrator, each with its goal, status, urgency (blocked > running > idle; a failed chat counts as blocked), blockedReason, pendingNotes, and the workspaces it owns. Top-level orchestrators are peers; a sub-orchestrator (create_orchestrator) has reportsTo (its parent's id) and depth, and is listed right after its parent. "you": true marks this chat. Quota continuations are collapsed into one orchestrator (continuedChain lists the ids; id is the live tip). Call it fresh for every "what's going on?" — state from earlier turns is stale. A workspace belongs to the orchestrator it is listed under. orchestratorId limits to one orchestrator; includeWorkspaces=false returns orchestrators only.${deps.outside ? ' Called from an app outside Sideboard, the whole-fleet answer also has unowned: workspaces no orchestrator owns, including the ones this chat started.' : ''}`,
    {
      orchestratorId: z.string().optional().describe('Orchestrator chat id; omit for the whole fleet.'),
      rootId: z.string().optional().describe('Legacy alias for orchestratorId.'),
      includeWorkspaces: z.boolean().optional().describe('Default true.'),
    },
    async ({ orchestratorId, rootId, includeWorkspaces }) => {
      const roots = buildOrgTree(deps.getThreads(true));
      const want = orchestratorId?.trim() || rootId?.trim();
      let scope: readonly OrgTreeNode[] = flattenOrgTree(roots);
      if (want) {
        const hit = findOrgNode(roots, want);
        if (!hit) {
          return { content: [{ type: 'text', text: `Not a live orchestrator: ${want}` }], isError: true };
        }
        scope = flattenOrgTree([hit]);
      }
      const fleet = fleetJson(scope, { includeWorkspaces, callerId: deps.callerId });
      // An outside chat starts parentless workspaces; buildFleet leaves those out.
      if (deps.outside && !want && includeWorkspaces !== false) {
        return mcpJson({ fleet, unowned: unownedWorkspacesJson(deps.getThreads(true)) });
      }
      return mcpJson({ fleet });
    },
  );
  if (deps.outside) attachSideboardCard(listOrg, 'fleet');

  server.tool(
    'note_orchestrator',
    `Leave a short note for another orchestrator — information only. It never starts, steers, or queues a turn: Sideboard stores it and shows it in that orchestrator's next turn (tagged with you and a link), and the user sees it in that chat. Use it to coordinate across goals (a shared file, a PR that touches their workspace, a heads-up). Refuses notes to yourself, to archived chats, and to workspace chats. Identical pending notes are merged. Max ${PEER_NOTE_MAX_CHARS} characters.`,
    {
      to: z.string().describe('Orchestrator chat id (from list_org).'),
      message: z.string().describe('The note. Plain and specific; link chats or PRs for detail.'),
    },
    async ({ to, message }) => {
      const note = deps.note ?? sendPeerNote;
      const result = await note({ fromId: deps.callerId, to, message });
      if (!result.ok) return { content: [{ type: 'text', text: result.error }], isError: true };
      return mcpJson({
        ok: true,
        noteId: result.noteId,
        to: result.to,
        deduped: result.deduped,
        pending: result.pending,
        delivery: 'Shown in their next turn. This did not start a turn.',
      });
    },
  );

  server.tool(
    'create_orchestrator',
    `Create a sub-orchestrator: an orchestration chat that reports to you and owns one workstream under your goal (for example "Reviews": pick up eng-review PRs). It gets its own workspaces, plan, and wake-ups, and wakes you when it errors or asks. Use only when the user explicitly asks for a sub-orchestrator or a separate workstream; otherwise open a workspace yourself (create_workspace). Omit parentChatId — Sideboard binds the orchestrator to this chat. Caps: ${MAX_ORCHESTRATOR_DEPTH + 1} levels of orchestrators, ${MAX_ORCHESTRATORS_PER_ROOT} live orchestrators in all. Pass prompt to start it now; otherwise send_to_chat its brief. Returns id and link.`,
    {
      goal: z.string().describe('The orchestrator\'s standing goal or role, one or two sentences. Repeated to it every turn.'),
      title: z.string().optional().describe('Short name (e.g. "Reviews"). The UI shows "<title> orchestrator". Omit for a nickname.'),
      prompt: z.string().optional().describe('First message to send now. Omit to create it idle.'),
      parentChatId: z
        .string()
        .optional()
        .describe('Usually omit. Sideboard binds the new orchestrator to this chat; a different id is ignored.'),
      parentThreadId: z.string().optional().describe('Legacy alias for parentChatId.'),
    },
    async (args) => {
      try {
        const result = await createOrchestratorChat(deps, args);
        return {
          content: [{ type: 'text', text: result.text }],
          ...(result.ok ? {} : { isError: true }),
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text', text: `create_orchestrator failed: ${message}` }], isError: true };
      }
    },
  );
}
