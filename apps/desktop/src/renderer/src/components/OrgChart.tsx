import { createContext, useContext, useEffect, useState } from 'react';
import { orgDisplayName } from '@sideboard/org-tree';
import type { ChatAttention } from '../lib/home-board';
import { orgRollupBadge, type OrgTreeNode, type OrgUrgency } from '../lib/org-chart';
import { attentionText } from '../lib/attention-view';
import { ThreadStatusIcon } from './ThreadStatusIcon';
import { CloudMark } from './CloudMark';

type OrgEntry = { id: string; urgency: OrgUrgency; status: string; blockedReason?: string | null };
type OrgState = Pick<ChatAttention, 'attention' | 'cause' | 'reason' | 'cloud'>;

/**
 * Without the chats at hand, the fleet's fields: an errored entry failed; a
 * running one works. Its "blocked" also covers orchestrator-only wakes, so it
 * is not shown as needs input here.
 */
export function fleetEntryState(entry: OrgEntry): OrgState {
  if (entry.status === 'error' || entry.status === 'broken') {
    return { attention: 'failed', cause: 'error', reason: entry.blockedReason?.trim() ?? '' };
  }
  if (entry.status === 'running' || entry.status === 'queued') return { attention: 'working', cause: 'running', reason: '' };
  return { attention: 'idle', cause: 'none', reason: '' };
}

/** Each entry's attention state (docs/system/attention.md). The panel passes the real chats' states. */
const OrgStateOf = createContext<(entry: OrgEntry) => OrgState>(fleetEntryState);

function useOrgState(entry: OrgEntry): OrgState {
  return useContext(OrgStateOf)(entry);
}

/**
 * Entries below `node` (workspaces and orchestrators, every level): how many need
 * you (needs input or failed) and how many are working. A collapsed section shows both.
 */
export function attentionBelow(
  node: OrgTreeNode,
  stateOf: (entry: OrgEntry) => OrgState,
): { needYou: number; working: number } {
  const out = { needYou: 0, working: 0 };
  const count = (entry: OrgEntry) => {
    const state = stateOf(entry).attention;
    if (state === 'needs_input' || state === 'failed') out.needYou += 1;
    else if (state === 'working') out.working += 1;
  };
  // Every chat in a workspace counts, not only its newest: an older chat can wait on a plan approval.
  for (const ws of node.workspaces) {
    for (const id of ws.chatIds) {
      count(id === ws.id ? ws : { id, urgency: 'idle', status: 'idle', blockedReason: null });
    }
  }
  for (const kid of node.orchestrators) {
    count(kid);
    const below = attentionBelow(kid, stateOf);
    out.needYou += below.needYou;
    out.working += below.working;
  }
  return out;
}

function stateClass(state: OrgState): string {
  return state.attention === 'needs_input' ? ' is-blocked' : state.attention === 'failed' ? ' is-failed' : '';
}

/** Subtree count only: each row's glyph carries attention (the fleet's urgency mixes in orchestrator wakes). */
function RollupBadge({ node }: { node: OrgTreeNode }) {
  const badge = orgRollupBadge(node);
  if (!badge) return null;
  return (
    <span className="org-rollup" title={badge.title}>
      {badge.text}
    </span>
  );
}

/**
 * Subtree count for an orchestrator (sidebar rows). Neutral on purpose: each
 * row's glyph and Needs you carry attention (docs/system/attention.md), and the
 * fleet's "blocked" mixes failures with orchestrator-only wakes.
 */
export function OrgRollupBadge({ node }: { node: OrgTreeNode | null | undefined }) {
  const badge = orgRollupBadge(node);
  if (!badge) return null;
  return (
    <span className="org-rollup" title={badge.title}>
      {badge.text}
    </span>
  );
}

function OrchestratorRow({
  node,
  defaultOpen,
  onSelect,
}: {
  node: OrgTreeNode;
  defaultOpen: boolean;
  onSelect: (id: string) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const name = orgDisplayName(node);
  const hasKids = node.orchestrators.length > 0 || node.workspaces.length > 0;
  const goal = node.goal && node.goal !== node.title ? node.goal : '';
  const state = useOrgState(node);
  const reason = state.attention === 'needs_input' || state.attention === 'failed' ? state.reason : '';
  return (
    <li className="org-node">
      <div className={`org-row${stateClass(state)}`}>
        <button
          type="button"
          className="org-caret"
          aria-label={open ? `Collapse ${name}` : `Expand ${name}`}
          aria-expanded={hasKids ? open : undefined}
          disabled={!hasKids}
          onClick={() => setOpen((v) => !v)}
        >
          {hasKids ? (open ? '▾' : '▸') : ''}
        </button>
        <button
          type="button"
          className="org-open"
          title={[`Open ${name}`, goal, reason].filter(Boolean).join(' — ')}
          onClick={() => onSelect(node.id)}
        >
          <ThreadStatusIcon state={state} />
          <span className="org-name">{name}</span>
          <CloudMark state={state} />
          {goal ? <span className="org-goal">{goal}</span> : null}
        </button>
        <RollupBadge node={node} />
      </div>
      {reason ? (
        <div className="thread-blocked-reason org-reason" title={attentionText(state)}>
          {reason}
        </div>
      ) : null}
      {open && hasKids ? (
        <OrgBranch node={node} onSelect={onSelect} showWorkspaces />
      ) : null}
    </li>
  );
}

function OrgBranch({
  node,
  onSelect,
  showWorkspaces,
  openFirstLevel = false,
}: {
  node: OrgTreeNode;
  onSelect: (id: string) => void;
  showWorkspaces: boolean;
  openFirstLevel?: boolean;
}) {
  return (
    <ul className="org-branch">
      {showWorkspaces
        ? node.workspaces.map((ws) => <OrgWorkspaceRow key={ws.id} ws={ws} onSelect={onSelect} />)
        : null}
      {node.orchestrators.map((m) => (
        <OrchestratorRow key={m.chainIds[0]} node={m} defaultOpen={openFirstLevel} onSelect={onSelect} />
      ))}
    </ul>
  );
}

function OrgWorkspaceRow({ ws, onSelect }: { ws: OrgTreeNode['workspaces'][number]; onSelect: (id: string) => void }) {
  const state = useOrgState(ws);
  return (
    <li className="org-node">
      <button
        type="button"
        className={`org-workspace${stateClass(state)}`}
        title={[`Open ${ws.title}`, attentionText(state)].filter(Boolean).join(' — ')}
        onClick={() => onSelect(ws.id)}
      >
        <ThreadStatusIcon state={state} />
        <span className="org-name">{ws.title}</span>
        <CloudMark state={state} />
        {ws.chatIds.length > 1 ? <span className="thread-meta">{ws.chatIds.length} agents</span> : null}
      </button>
    </li>
  );
}

/**
 * Org chart for the open orchestrator: who it reports to, and every orchestrator below
 * it (recursive). The Sub-orchestrators list starts collapsed, like the Agents roster
 * above (per orchestrator, not remembered); its header still counts what needs you and
 * what is working. Its own workspaces stay on the Agents roster.
 */
export function OrgChart({
  node,
  reportsTo,
  onSelect,
  onOpenOrgChart,
  stateOf = fleetEntryState,
}: {
  node: OrgTreeNode | null;
  reportsTo: OrgTreeNode | null;
  onSelect: (id: string) => void;
  onOpenOrgChart?: () => void;
  /** Each entry's attention state from its chat; the fleet's fields when omitted. */
  stateOf?: (entry: OrgEntry) => OrgState;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [node?.chainIds[0]]);
  if (!node) return null;
  const reports = node.orchestrators.length;
  if (!reportsTo && reports === 0) return null;
  const { needYou: below, working } = attentionBelow(node, stateOf);
  return (
    <OrgStateOf.Provider value={stateOf}>
      <div className="child-list is-expanded org-chart">
        <div className="child-list-meta">
          {reportsTo ? (
            <button
              type="button"
              className="child-chip org-reports-to"
              title={`Back to ${orgDisplayName(reportsTo)}`}
              onClick={() => onSelect(reportsTo.id)}
            >
              <ThreadStatusIcon state={stateOf(reportsTo)} />
              <span className="child-chip-title">Reports to {orgDisplayName(reportsTo)}</span>
            </button>
          ) : null}
          {reports > 0 ? (
            <button
              type="button"
              className="child-list-toggle"
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
            >
              <span className="child-list-caret" aria-hidden>
                {open ? '▾' : '▸'}
              </span>
              <span className="thread-meta">
                Sub-orchestrators · {reports}
              </span>
              {below > 0 ? (
                <span className="child-chip-needs is-neutral" title="Workspaces or orchestrators below that need input or failed">
                  {below} need{below === 1 ? 's' : ''} you
                </span>
              ) : null}
              {working > 0 ? (
                <span className="thread-meta" title="Workspaces or orchestrators below that are working">
                  {working} working
                </span>
              ) : null}
            </button>
          ) : null}
          {reports > 0 && onOpenOrgChart ? (
            <button type="button" className="org-chart-link" title="Open the full-page org chart" onClick={onOpenOrgChart}>
              Full chart
            </button>
          ) : null}
        </div>
        {open && reports > 0 ? <OrgBranch node={node} onSelect={onSelect} showWorkspaces={false} /> : null}
      </div>
    </OrgStateOf.Provider>
  );
}
