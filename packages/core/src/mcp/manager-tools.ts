import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  buildOrgTree,
  createManagerBlockedReason,
  findOrgNode,
  isOrgManagerThread,
  managerDisplayName,
  MAX_MANAGER_DEPTH,
  MAX_MANAGERS_PER_ROOT,
  type OrgTreeNode,
} from '../orchestrator/org-tree.js';
import type { Thread } from '../types/thread.js';
import { mcpJson } from './issue-list.js';

export type CreateManagerArgs = {
  goal: string;
  title?: string;
  prompt?: string;
  parentChatId?: string;
  parentThreadId?: string;
};

export type ManagerToolDeps = {
  getThread(id: string): Thread | null | undefined;
  getThreads(includeArchived: boolean): Thread[];
  createChat(opts: { title?: string; sourceRef: string; parentThreadId: string }): Thread;
  ensureChiefOfStaff(): Thread;
  send?(id: string, prompt: string): Promise<unknown>;
  /** `SIDEBOARD_ORCHESTRATOR_THREAD_ID` of the calling chat. Wins over an argument id. */
  envParentId?: string;
};

/**
 * Create a manager (orchestration chat) that reports to the calling chat.
 * Parent binding matches create_workspace: the env id wins over a
 * hallucinated argument; with neither, the Chief of Staff.
 */
export async function createManagerChat(
  deps: ManagerToolDeps,
  args: CreateManagerArgs,
): Promise<{ ok: true; text: string } | { ok: false; text: string }> {
  const goal = args.goal?.trim();
  if (!goal) return { ok: false, text: 'create_manager needs a goal.' };
  const argParentId = args.parentChatId?.trim() || args.parentThreadId?.trim() || '';
  const envParentId = deps.envParentId?.trim() || '';
  let parent: Thread | null = null;
  let parentCorrectedFrom: string | undefined;
  if (envParentId) {
    parent = deps.getThread(envParentId) ?? null;
    if (parent && argParentId && argParentId !== envParentId) parentCorrectedFrom = argParentId;
  }
  if (!parent && argParentId) parent = deps.getThread(argParentId) ?? null;
  if (!parent) {
    if (argParentId) parentCorrectedFrom = argParentId;
    parent = deps.ensureChiefOfStaff();
  }
  if (!isOrgManagerThread(parent) || parent.status === 'archived') {
    return {
      ok: false,
      text: `create_manager: ${parent.id} is not a live manager or the Chief of Staff. Only managers can create managers. Workspaces cannot.`,
    };
  }
  const roots = buildOrgTree(deps.getThreads(true));
  const blocked = createManagerBlockedReason(roots, parent.id);
  if (blocked) return { ok: false, text: blocked };
  const parentNode = findOrgNode(roots, parent.id);
  const created = deps.createChat({
    title: args.title?.trim() || undefined,
    sourceRef: goal,
    parentThreadId: parent.id,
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
      name: managerDisplayName(created),
      goal,
      link: `sideboard://chat/${created.id}`,
      parentChatId: parent.id,
      reportsTo: managerDisplayName(parent),
      depth: (parentNode?.depth ?? 0) + 1,
      started,
      ...(parentCorrectedFrom
        ? { parentCorrectedFrom, parentNote: `Ignored parentChatId ${parentCorrectedFrom}; the manager reports to ${parent.id}.` }
        : {}),
      ...(started ? {} : { next: 'send_to_chat this manager its first brief, then wait_for_turn.' }),
    }),
  };
}

type OrgNodeJson = {
  id: string;
  name: string;
  title: string;
  goal: string;
  status: string;
  urgency: string;
  blockedReason?: string;
  depth: number;
  reportsTo: string | null;
  link: string;
  continuedChain?: string[];
  rollup: OrgTreeNode['rollup'];
  workspaces?: Array<{
    id: string;
    title: string;
    status: string;
    urgency: string;
    blockedReason?: string;
    chats: number;
    link: string;
  }>;
  managers: OrgNodeJson[];
};

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

export function orgTreeJson(
  nodes: readonly OrgTreeNode[],
  opts?: { includeWorkspaces?: boolean },
): OrgNodeJson[] {
  const withWs = opts?.includeWorkspaces !== false;
  return nodes.map((n) => ({
    id: n.id,
    name: managerDisplayName(n),
    title: n.title,
    goal: clip(n.goal, 160),
    status: n.status,
    urgency: n.urgency,
    ...(n.blockedReason ? { blockedReason: clip(n.blockedReason, 200) } : {}),
    depth: n.depth,
    reportsTo: n.parentId,
    link: `sideboard://chat/${n.id}`,
    ...(n.chainIds.length > 1 ? { continuedChain: n.chainIds } : {}),
    rollup: n.rollup,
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
    managers: orgTreeJson(n.managers, opts),
  }));
}

/** Orchestration-profile only: create_manager + list_org. Worktree agents never get these. */
export function registerManagerTools(server: McpServer, deps: ManagerToolDeps): void {
  server.tool(
    'create_manager',
    `Create a manager: an orchestration chat that reports to you and owns one goal or role (for example "Reviews": pick up eng-review PRs). It gets its own workspaces, plan, and wake-ups. Delegate to a manager when the work is a standing role or several workspaces under one goal; open a workspace yourself (create_workspace) for a single ticket, PR, or branch. Check list_org first and reuse a manager that already owns the goal. Omit parentChatId — Sideboard binds the manager to this chat. Caps: depth ${MAX_MANAGER_DEPTH} below the Chief of Staff, ${MAX_MANAGERS_PER_ROOT} live managers in the org. Pass prompt to start it now; otherwise send_to_chat its brief. Returns id and link.`,
    {
      goal: z.string().describe('The manager\'s standing goal or role, one or two sentences. Repeated to it every turn.'),
      title: z.string().optional().describe('Short name (e.g. "Reviews"). The UI shows "<title> manager". Omit for a nickname.'),
      prompt: z.string().optional().describe('First message to send now. Omit to create it idle.'),
      parentChatId: z
        .string()
        .optional()
        .describe('Usually omit. Sideboard binds the new manager to this chat; a different id is ignored.'),
      parentThreadId: z.string().optional().describe('Legacy alias for parentChatId.'),
    },
    async (args) => {
      try {
        const result = await createManagerChat(deps, args);
        return {
          content: [{ type: 'text', text: result.text }],
          ...(result.ok ? {} : { isError: true }),
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text', text: `create_manager failed: ${message}` }], isError: true };
      }
    },
  );

  server.tool(
    'list_org',
    'The org chart in one call: Chief of Staff → managers → workspaces. Each manager has its goal, status, urgency (blocked > running > idle; a failed chat counts as blocked), blockedReason, and a rollup (workspace/manager counts and the most urgent status under it). Quota continuations are collapsed into one manager (continuedChain lists the ids; id is the live tip). Parentless managers report to the Chief of Staff. Use this for "what\'s going on?" before list_board / list_chats. rootId limits to that manager\'s subtree; includeWorkspaces=false returns managers only.',
    {
      rootId: z.string().optional().describe('Manager chat id; omit for the whole org.'),
      includeWorkspaces: z.boolean().optional().describe('Default true.'),
    },
    async ({ rootId, includeWorkspaces }) => {
      const roots = buildOrgTree(deps.getThreads(true));
      let scope: readonly OrgTreeNode[] = roots;
      if (rootId?.trim()) {
        const hit = findOrgNode(roots, rootId.trim());
        if (!hit) {
          return {
            content: [{ type: 'text', text: `Not a live manager: ${rootId}` }],
            isError: true,
          };
        }
        scope = [hit];
      }
      const chief = roots.find((n) => n.chiefOfStaff) ?? null;
      return mcpJson({
        chiefOfStaffId: chief?.id ?? null,
        ...(chief ? {} : { note: 'No Chief of Staff yet; these managers report to it once it exists.' }),
        org: orgTreeJson(scope, { includeWorkspaces }),
      });
    },
  );
}
