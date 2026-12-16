import { useEffect, useState } from 'react';
import { orgDisplayName } from '@sideboard/org-tree';
import { orgRollupBadge, type OrgTreeNode, type OrgUrgency } from '../lib/org-chart';

function UrgencyDot({ urgency, title }: { urgency: OrgUrgency; title?: string }) {
  return <span className={`dot ${urgency === 'blocked' ? 'blocked' : urgency}`} title={title ?? urgency} />;
}

function RollupBadge({ node }: { node: OrgTreeNode }) {
  const badge = orgRollupBadge(node);
  if (!badge) return null;
  return (
    <span className={`org-rollup is-${badge.urgency}`} title={badge.title}>
      {badge.text}
      {badge.urgency !== 'idle' ? ` · ${badge.urgency}` : ''}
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
  return (
    <li className="org-node">
      <div className={`org-row${node.urgency === 'blocked' ? ' is-blocked' : ''}`}>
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
          title={[`Open ${name}`, goal, node.blockedReason].filter(Boolean).join(' — ')}
          onClick={() => onSelect(node.id)}
        >
          <UrgencyDot urgency={node.urgency} title={node.blockedReason ?? node.status} />
          <span className="org-name">{name}</span>
          {goal ? <span className="org-goal">{goal}</span> : null}
        </button>
        <RollupBadge node={node} />
      </div>
      {node.blockedReason ? (
        <div className="thread-blocked-reason org-reason" title={node.blockedReason}>
          {node.blockedReason}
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
        ? node.workspaces.map((ws) => (
            <li key={ws.id} className="org-node">
              <button
                type="button"
                className={`org-workspace${ws.urgency === 'blocked' ? ' is-blocked' : ''}`}
                title={[`Open ${ws.title}`, ws.blockedReason].filter(Boolean).join(' — ')}
                onClick={() => onSelect(ws.id)}
              >
                <UrgencyDot urgency={ws.urgency} title={ws.blockedReason ?? ws.status} />
                <span className="org-name">{ws.title}</span>
                {ws.chatIds.length > 1 ? (
                  <span className="thread-meta">{ws.chatIds.length} agents</span>
                ) : null}
              </button>
            </li>
          ))
        : null}
      {node.orchestrators.map((m) => (
        <OrchestratorRow key={m.chainIds[0]} node={m} defaultOpen={openFirstLevel} onSelect={onSelect} />
      ))}
    </ul>
  );
}

/**
 * Org chart for the open orchestrator: who it reports to, and every orchestrator below
 * it (recursive). Direct reports show; deeper levels start collapsed. Its own
 * workspaces stay on the Agents roster above.
 */
export function OrgChart({
  node,
  reportsTo,
  onSelect,
  onOpenOrgChart,
}: {
  node: OrgTreeNode | null;
  reportsTo: OrgTreeNode | null;
  onSelect: (id: string) => void;
  onOpenOrgChart?: () => void;
}) {
  const [open, setOpen] = useState(true);
  useEffect(() => setOpen(true), [node?.chainIds[0]]);
  if (!node) return null;
  const reports = node.orchestrators.length;
  if (!reportsTo && reports === 0) return null;
  return (
    <div className="child-list is-expanded org-chart">
      <div className="child-list-meta">
        {reportsTo ? (
          <button
            type="button"
            className="child-chip org-reports-to"
            title={`Back to ${orgDisplayName(reportsTo)}`}
            onClick={() => onSelect(reportsTo.id)}
          >
            <UrgencyDot urgency={reportsTo.urgency} />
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
            {node.rollup.blocked > 0 ? (
              <span className="child-chip-needs" title="Orchestrators or workspaces below that are blocked or failed">
                {node.rollup.blocked} blocked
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
  );
}
