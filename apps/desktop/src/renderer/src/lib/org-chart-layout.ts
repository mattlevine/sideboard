import type { Thread } from '@sideboard-ai/core';
import { orgDisplayName } from '@sideboard/org-tree';
import { agentKindLabel } from './agent-kind-label';
import { chatAttention, type AttentionThread } from './home-board';
import { isPrOwnerChat } from './pr-owner-chats';
import { buildOrgTree, orgRollupBadge, type OrgTreeNode } from './org-chart';

/**
 * Layout data for the full-page Org chart (orchestrators → sub-orchestrators →
 * workspaces → their agents). Built from `buildOrgTree` — the same tree
 * `list_org` returns — so there is no second tree builder. Pure: the view only
 * draws what this returns.
 */

/**
 * Card state, most urgent first: the attention state (docs/system/attention.md)
 * as the chart groups it. blocked = needs input, error = failed, running =
 * working; everything else draws as idle.
 */
export type OrgCardStatus = 'blocked' | 'error' | 'running' | 'idle';

const STATUS_RANK: Record<OrgCardStatus, number> = { blocked: 3, error: 2, running: 1, idle: 0 };

export interface OrgChartAgent {
  id: string;
  agent: string;
  title: string;
  status: OrgCardStatus;
  /** The cloud is doing its work, or waiting on the person there. */
  cloud?: true;
}

export interface OrgChartWorkspace {
  key: string;
  /** Chat to open (newest on the checkout). */
  id: string;
  title: string;
  agent: string;
  status: OrgCardStatus;
  blockedReason: string | null;
  /** The agent chat `blockedReason` comes from (its question or error); the reason line's hover card. */
  blockedId: string | null;
  /** Every chat (agent) on this checkout, oldest first; listed under the workspace. */
  agents: OrgChartAgent[];
  /** The cloud is doing its work, or waiting on the person there. */
  cloud?: true;
}

export interface OrgChartCard {
  /** Stable across quota failover (the chain's first chat). */
  key: string;
  /** Chain tip — the chat to open. */
  id: string;
  title: string;
  goal: string;
  agent: string;
  status: OrgCardStatus;
  blockedReason: string | null;
  /** Earlier chats in a collapsed quota chain (0 for a single chat). */
  continued: number;
  rollup: { text: string; title: string } | null;
  depth: number;
  workspaces: OrgChartWorkspace[];
  /** Workspaces not shown while the list is collapsed. */
  moreWorkspaces: number;
  /** Workspace list toggle key, when the list is long enough to collapse. */
  workspacesToggle: string | null;
  workspacesOpen: boolean;
  orchestrators: OrgChartCard[];
  /** Orchestrators below this one (all levels), counted while collapsed. */
  hiddenOrchestrators: number;
  /** Sub-orchestrator toggle key, when it has any. */
  orchestratorsToggle: string | null;
  orchestratorsOpen: boolean;
  /** The cloud is doing its work, or waiting on the person there. */
  cloud?: true;
}

export interface OrgChartLayout {
  roots: OrgChartCard[];
  orchestrators: number;
  workspaces: number;
  blocked: number;
}

/** Workspaces shown before "+N more". */
export const ORG_CHART_WORKSPACE_PREVIEW = 3;
/** Orchestrators at this depth or deeper start with their reports collapsed. */
export const ORG_CHART_COLLAPSED_DEPTH = 1;

type ChatFields = Pick<Thread, 'id' | 'title' | 'agent' | 'acpHarness' | 'status' | 'lastError'> & AttentionThread;

/** From the chat's attention state: needs input > failed > working > the rest. */
export function orgCardStatus(thread: ChatFields): { status: OrgCardStatus; reason: string | null; cloud?: true } {
  const state = chatAttention(thread, { prOwner: isPrOwnerChat(thread.id) });
  const cloud = state.cloud ? { cloud: true as const } : {};
  if (state.attention === 'needs_input') return { status: 'blocked', reason: state.reason || null, ...cloud };
  if (state.attention === 'failed') return { status: 'error', reason: state.reason || null };
  if (state.attention === 'working') return { status: 'running', reason: null, ...cloud };
  return { status: 'idle', reason: null };
}

const agentOf = (t: ChatFields | undefined) => (t ? agentKindLabel(t.agent, t.acpHarness) : '');

/**
 * By default an orchestrator's reports (`<key>:orgs`) start open above
 * ORG_CHART_COLLAPSED_DEPTH, and its workspaces (`<key>:ws`) start capped at
 * ORG_CHART_WORKSPACE_PREVIEW (none at the collapsed depth). `expandAll` makes
 * everything open instead. `toggled` holds keys the person flipped from that
 * baseline.
 */
export function buildOrgChartLayout(
  threads: readonly Thread[],
  toggled: ReadonlySet<string> = new Set(),
  expandAll = false,
): OrgChartLayout {
  const byId = new Map(threads.map((t) => [t.id, t]));
  const roots = buildOrgTree(threads);
  const open = (key: string, byDefault: boolean) => (expandAll || byDefault) !== toggled.has(key);

  const card = (node: OrgTreeNode): OrgChartCard => {
    const key = node.chainIds[0] ?? node.id;
    const tip = byId.get(node.id);
    const own = tip ? orgCardStatus(tip) : { status: 'idle' as const, reason: null };
    const deep = node.depth >= ORG_CHART_COLLAPSED_DEPTH;

    const allWorkspaces = node.workspaces.map((ws): OrgChartWorkspace => {
      const agents = ws.chatIds.flatMap((id): OrgChartAgent[] => {
        const chat = byId.get(id);
        if (!chat) return [];
        const { status, cloud } = orgCardStatus(chat);
        return [{ id, agent: agentOf(chat), title: chat.title?.trim() || 'Untitled', status, ...(cloud ? { cloud } : {}) }];
      });
      let best: { status: OrgCardStatus; reason: string | null; id: string | null; cloud?: true } = { status: 'idle', reason: null, id: null };
      for (const id of ws.chatIds) {
        const chat = byId.get(id);
        const s = chat ? orgCardStatus(chat) : null;
        if (s && STATUS_RANK[s.status] > STATUS_RANK[best.status]) best = { ...s, id };
      }
      return {
        key: ws.worktreePath || ws.id,
        id: ws.id,
        title: ws.title,
        agent: agentOf(byId.get(ws.id)),
        status: best.status,
        blockedReason: best.reason,
        blockedId: best.reason ? best.id : null,
        agents,
        ...(best.cloud ? { cloud: best.cloud } : {}),
      };
    });
    allWorkspaces.sort((a, b) => STATUS_RANK[b.status] - STATUS_RANK[a.status]);
    const preview = deep ? 0 : ORG_CHART_WORKSPACE_PREVIEW;
    const wsToggle = allWorkspaces.length > preview ? `${key}:ws` : null;
    const wsOpen = wsToggle ? open(wsToggle, false) : true;
    const workspaces = wsOpen ? allWorkspaces : allWorkspaces.slice(0, preview);

    const orgToggle = node.orchestrators.length > 0 ? `${key}:orgs` : null;
    const orgOpen = orgToggle ? open(orgToggle, !deep) : false;
    const badge = orgRollupBadge(node);
    return {
      key,
      id: node.id,
      title: orgDisplayName(node),
      goal: node.goal && node.goal !== node.title ? node.goal : '',
      // Run by a chat in Claude / Codex: say so where the agent goes.
      agent: node.runFrom ? `run from ${node.runFrom}` : agentOf(tip),
      status: own.status,
      blockedReason: own.reason,
      ...('cloud' in own && own.cloud ? { cloud: own.cloud } : {}),
      continued: node.chainIds.length - 1,
      rollup: badge ? { text: badge.text, title: badge.title } : null,
      depth: node.depth,
      workspaces,
      moreWorkspaces: allWorkspaces.length - workspaces.length,
      workspacesToggle: wsToggle,
      workspacesOpen: wsOpen,
      orchestrators: orgOpen ? node.orchestrators.map(card) : [],
      hiddenOrchestrators: orgOpen ? 0 : node.rollup.orchestrators,
      orchestratorsToggle: orgToggle,
      orchestratorsOpen: orgOpen,
    };
  };

  const totals = roots.reduce(
    (acc, n) => ({
      orchestrators: acc.orchestrators + 1 + n.rollup.orchestrators,
      workspaces: acc.workspaces + n.rollup.workspaces,
      blocked: acc.blocked + n.rollup.blocked + (n.urgency === 'blocked' ? 1 : 0),
    }),
    { orchestrators: 0, workspaces: 0, blocked: 0 },
  );
  return { roots: roots.map(card), ...totals };
}
