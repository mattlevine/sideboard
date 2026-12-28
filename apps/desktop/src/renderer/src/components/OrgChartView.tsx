import { useMemo, useState } from 'react';
import type { Thread } from '@sideboard-ai/core';
import {
  buildOrgChartLayout,
  type OrgCardStatus,
  type OrgChartCard,
  type OrgChartWorkspace,
} from '../lib/org-chart-layout';
import { useChatPreview } from '../lib/chat-preview-context';
import { OrgChartCanvas } from './OrgChartCanvas';
import { ThreadStatusIcon } from './ThreadStatusIcon';
import { orgCardAttention } from '../lib/attention-view';
import { SidebarToggle } from './SidebarToggle';

/** Same glyph and color as the sidebar for each state (docs/system/attention.md). */
function Dot({ status, title }: { status: OrgCardStatus; title?: string | null }) {
  return <ThreadStatusIcon state={orgCardAttention(status, title)} />;
}

/**
 * A workspace and, under it, every agent (chat) on its checkout — the sidebar's
 * nested rows. Both show the same chat hover card as the sidebar (no native tooltip);
 * so does a question / error line, for the chat it came from.
 * A workspace with one chat is one row: its agent kind sits on the workspace row
 * instead of a sub-row that would repeat the same title.
 */
function WorkspaceCard({ ws, onOpen }: { ws: OrgChartWorkspace; onOpen: (id: string) => void }) {
  const preview = useChatPreview();
  const only = ws.agents.length === 1 ? ws.agents[0]! : null;
  return (
    <li className={`orgc-ws is-${ws.status}`}>
      <button
        type="button"
        className="orgc-ws-open"
        aria-label={`Open ${ws.title}`}
        {...preview.trigger(ws.id, { prefer: 'right', worktree: true })}
        onClick={() => onOpen(ws.id)}
      >
        <Dot status={ws.status} title={ws.blockedReason} />
        <span className="orgc-title">{ws.title}</span>
        {only?.cloud || (!only && ws.cloud) ? <span className="board-badge cloud-mark">Cloud</span> : null}
        {ws.agents.length > 1 ? <span className="orgc-agent">{ws.agents.length} agents</span> : null}
        {only?.agent ? <span className="orgc-agent-kind">{only.agent}</span> : null}
      </button>
      {ws.blockedReason ? (
        <div className="orgc-reason" {...preview.trigger(ws.blockedId ?? ws.id, { prefer: 'right', worktree: true })}>
          {ws.blockedReason}
        </div>
      ) : null}
      {ws.agents.length > 1 ? (
        <ul className="orgc-agents" aria-label={`Agents in ${ws.title}`}>
          {ws.agents.map((a) => (
            <li key={a.id}>
              <button
                type="button"
                className={`orgc-agent-row is-${a.status}`}
                aria-label={`Open ${a.title} (${a.agent})`}
                {...preview.trigger(a.id, { prefer: 'right', worktree: true })}
                onClick={() => onOpen(a.id)}
              >
                <Dot status={a.status} />
                <span className="orgc-agent-title">{a.title}</span>
                {a.cloud ? <span className="board-badge cloud-mark">Cloud</span> : null}
                {a.agent ? <span className="orgc-agent-kind">{a.agent}</span> : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function OrchestratorCard({
  card,
  onOpen,
  onToggle,
}: {
  card: OrgChartCard;
  onOpen: (id: string) => void;
  onToggle: (key: string) => void;
}) {
  const preview = useChatPreview();
  const hasReports = card.orchestrators.length > 0;
  return (
    <li className="orgc-node">
      <div className="orgc-unit">
        <div className={`orgc-card is-${card.status}`}>
          <button
            type="button"
            className="orgc-card-open"
            aria-label={[`Open ${card.title}`, card.goal].filter(Boolean).join(' — ')}
            {...preview.trigger(card.id, { prefer: 'right' })}
            onClick={() => onOpen(card.id)}
          >
            <span className="orgc-card-top">
              <Dot status={card.status} title={card.blockedReason} />
              <span className="orgc-title">{card.title}</span>
              {card.cloud ? <span className="board-badge cloud-mark">Cloud</span> : null}
              {card.rollup ? (
                <span className="orgc-rollup" title={card.rollup.title}>
                  {card.rollup.text}
                </span>
              ) : null}
            </span>
            {card.goal ? <span className="orgc-goal">{card.goal}</span> : null}
            <span className="orgc-agent">
              {card.agent}
              {card.continued > 0 ? ` · continued ×${card.continued}` : ''}
            </span>
          </button>
          {card.blockedReason ? (
            <div className="orgc-reason" {...preview.trigger(card.id, { prefer: 'right' })}>
              {card.blockedReason}
            </div>
          ) : null}
        </div>
        {card.workspaces.length > 0 || card.workspacesToggle ? (
          <ul className="orgc-ws-list">
            {card.workspaces.map((ws) => (
              <WorkspaceCard key={ws.key} ws={ws} onOpen={onOpen} />
            ))}
            {card.workspacesToggle ? (
              <li className="orgc-ws orgc-more-row">
                <button type="button" className="orgc-more" onClick={() => onToggle(card.workspacesToggle!)}>
                  {card.workspacesOpen
                    ? 'Show fewer'
                    : `+${card.moreWorkspaces} more workspace${card.moreWorkspaces === 1 ? '' : 's'}`}
                </button>
              </li>
            ) : null}
          </ul>
        ) : null}
        {card.orchestratorsToggle ? (
          <button
            type="button"
            className="orgc-more orgc-reports-toggle"
            aria-expanded={card.orchestratorsOpen}
            onClick={() => onToggle(card.orchestratorsToggle!)}
          >
            {card.orchestratorsOpen
              ? '▾ Collapse'
              : `▸ +${card.hiddenOrchestrators} orchestrator${card.hiddenOrchestrators === 1 ? '' : 's'}`}
          </button>
        ) : null}
      </div>
      {hasReports ? <OrgLevel cards={card.orchestrators} onOpen={onOpen} onToggle={onToggle} /> : null}
    </li>
  );
}

function OrgLevel({
  cards,
  onOpen,
  onToggle,
}: {
  cards: OrgChartCard[];
  onOpen: (id: string) => void;
  onToggle: (key: string) => void;
}) {
  return (
    <ul className="orgc-level">
      {cards.map((c) => (
        <OrchestratorCard key={c.key} card={c} onOpen={onOpen} onToggle={onToggle} />
      ))}
    </ul>
  );
}

/**
 * Full-page org chart: top-down, orchestrators → sub-orchestrators → their
 * workspaces → each workspace's agents. Plain DOM + CSS connectors — the `show_plan`
 * Mermaid renderer has no clickable cards or collapse. Opens shrunk to fit;
 * zoom and pan live in OrgChartCanvas.
 */
export function OrgChartView({
  threads,
  leftSidebarOpen,
  onToggleLeftSidebar,
  onOpenThread,
}: {
  /** Live and archived chats (archived ones keep lineage for ownership). */
  threads: readonly Thread[];
  leftSidebarOpen: boolean;
  onToggleLeftSidebar: () => void;
  onOpenThread: (id: string) => void;
}) {
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const [expandAll, setExpandAll] = useState(false);
  const layout = useMemo(() => buildOrgChartLayout(threads, toggled, expandAll), [threads, toggled, expandAll]);

  const toggle = (key: string) => {
    setToggled((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const summary = [
    `${layout.orchestrators} orchestrator${layout.orchestrators === 1 ? '' : 's'}`,
    `${layout.workspaces} workspace${layout.workspaces === 1 ? '' : 's'}`,
    layout.blocked ? `${layout.blocked} blocked` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <section className="panel board org-chart-page">
      {!leftSidebarOpen && (
        <div className="board-chrome">
          <SidebarToggle side="left" open={false} onClick={onToggleLeftSidebar} />
          <div className="board-chrome-spacer" />
        </div>
      )}
      <div className="panel-header">
        <h2>Org chart</h2>
        <span className="thread-meta">{summary}</span>
        <div className="org-chart-page-spacer" />
        <button
          type="button"
          className="toolbar-ghost-btn"
          onClick={() => {
            setToggled(new Set());
            setExpandAll((v) => !v);
          }}
        >
          {expandAll ? 'Collapse' : 'Expand all'}
        </button>
      </div>
      {layout.roots.length === 0 ? (
        <div className="org-chart-empty thread-meta">No orchestrators yet. Start one with + next to Orchestration.</div>
      ) : (
        <OrgChartCanvas onOpen={onOpenThread}>
          {(open) => (
            <div className="orgc-tree">
              <OrgLevel cards={layout.roots} onOpen={open} onToggle={toggle} />
            </div>
          )}
        </OrgChartCanvas>
      )}
    </section>
  );
}
