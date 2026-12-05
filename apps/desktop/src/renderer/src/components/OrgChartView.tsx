import { useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { Thread } from '@sideboard-ai/core';
import {
  buildOrgChartLayout,
  type OrgCardStatus,
  type OrgChartCard,
  type OrgChartWorkspace,
} from '../lib/org-chart-layout';
import { SidebarToggle } from './SidebarToggle';

const STATUS_TITLE: Record<OrgCardStatus, string> = {
  blocked: 'Blocked',
  error: 'Error',
  running: 'Running',
  idle: 'Idle',
};

function Dot({ status, title }: { status: OrgCardStatus; title?: string | null }) {
  return <span className={`dot ${status}`} title={title || STATUS_TITLE[status]} />;
}

function WorkspaceCard({ ws, onOpen }: { ws: OrgChartWorkspace; onOpen: (id: string) => void }) {
  return (
    <li className={`orgc-ws is-${ws.status}`}>
      <button type="button" className="orgc-ws-open" title={`Open ${ws.title}`} onClick={() => onOpen(ws.id)}>
        <Dot status={ws.status} title={ws.blockedReason} />
        <span className="orgc-title">{ws.title}</span>
        {ws.agents.length <= 1 && ws.agent ? <span className="orgc-agent">{ws.agent}</span> : null}
      </button>
      {ws.blockedReason ? (
        <div className="orgc-reason" title={ws.blockedReason}>
          {ws.blockedReason}
        </div>
      ) : null}
      {ws.agents.length > 1 ? (
        <div className="orgc-chips">
          {ws.agents.map((a) => (
            <button
              key={a.id}
              type="button"
              className="orgc-chip"
              title={`Open ${a.title} (${a.agent})`}
              onClick={() => onOpen(a.id)}
            >
              <Dot status={a.status} />
              {a.agent}
            </button>
          ))}
        </div>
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
  const hasReports = card.orchestrators.length > 0;
  return (
    <li className="orgc-node">
      <div className="orgc-unit">
        <div className={`orgc-card is-${card.status}${card.root ? ' is-root' : ''}`}>
          <button
            type="button"
            className="orgc-card-open"
            title={[`Open ${card.title}`, card.goal].filter(Boolean).join(' — ')}
            onClick={() => onOpen(card.id)}
          >
            <span className="orgc-card-top">
              <Dot status={card.status} title={card.blockedReason} />
              <span className="orgc-title">{card.title}</span>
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
            <div className="orgc-reason" title={card.blockedReason}>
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
 * Full-page org chart: top-down, Chief of Staff → orchestrators → their
 * workspaces (agents as chips). Plain DOM + CSS connectors — the `show_plan`
 * Mermaid renderer has no clickable cards or collapse. Scrolls both ways; drag
 * the background to pan.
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
  const scroller = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);

  const toggle = (key: string) => {
    setExpandAll(false);
    setToggled((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = scroller.current;
    if (!el || e.button !== 0 || (e.target as HTMLElement).closest('button, a')) return;
    drag.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
    el.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = scroller.current;
    if (!el || !drag.current) return;
    el.scrollLeft = drag.current.left - (e.clientX - drag.current.x);
    el.scrollTop = drag.current.top - (e.clientY - drag.current.y);
  };
  const endDrag = () => {
    drag.current = null;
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
      <div
        ref={scroller}
        className="org-chart-scroll"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        {layout.roots.length === 0 ? (
          <div className="org-chart-empty thread-meta">No orchestrators yet. Open the Chief of Staff to start one.</div>
        ) : (
          <div className="orgc-tree">
            <OrgLevel cards={layout.roots} onOpen={onOpenThread} onToggle={toggle} />
          </div>
        )}
      </div>
    </section>
  );
}
