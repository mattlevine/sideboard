import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import type { Thread } from '@sideboard-ai/core';
import {
  agentsRosterActivityPreview,
  agentsRosterNeedsYouLine,
  agentsRosterPlanStep,
  ownerPlanBoard,
  sortAgentsRosterChildren,
  type AgentsRosterPlanStep,
} from '@sideboard/plan-file';
import {
  coerceOrderBoard,
  type OrderBoard,
  type WaterfallChain,
} from '@sideboard/order-view';
import {
  connectedOrchestrator,
  MAX_ORCHESTRATOR_ANCESTOR_HOPS,
} from '@sideboard/orchestrator-ancestor';
import { personNeedsYouBlock, visibleAgentBlock } from '../lib/home-board';
import { useLiveThread } from '../lib/live-paint-context';
import { useChatPreview } from '../lib/chat-preview-context';
import { isOrchestratorThread } from '../lib/global-workspace';
import type { ScheduleThisPrefill } from '../lib/schedule-this';
import { ThreadPanel } from './ThreadPanel';
import { OrgChart } from './OrgChart';
import { buildOrgTree, findOrgNode, nestOrgRoster } from '../lib/org-chart';

interface Props {
  thread: Thread;
  childThreads: Thread[];
  /** Live + archived threads for the org chart (archived only link quota chains). */
  orgThreads?: Thread[];
  worktreeChats: Thread[];
  onRefresh: () => void;
  onSelectChild: (id: string) => void;
  /** Full-page Org chart (the sub-orchestrator tree links to it). */
  onShowOrgChart?: () => void;
  onSelectChat: (id: string, created?: Thread) => void;
  /** Leave the chat pane when the last orchestration/global tab is archived. */
  onLeaveThread?: () => void;
  composerPrefill?: string;
  onComposerPrefillConsumed?: () => void;
  findChatCmd?: { nonce: number; query: string } | null;
  onFindChatConsumed?: () => void;
  leftSidebarToggle?: ReactNode;
  rightSidebarToggle?: ReactNode;
  /** Open another thread from a sideboard://chat/<id> markdown link. */
  onOpenThreadLink?: (threadRef: string) => void;
  openUrls?: string[];
  openUrl?: string | null;
  onSelectUrl?: (url: string) => void;
  onCloseUrl?: (url: string) => void;
  onNavigateUrl?: (from: string, to: string) => void;
  onShowChat?: () => void;
  urlPreviewSuspended?: boolean;
  prPageOpen?: boolean;
  onSelectPrPage?: () => void;
  onClosePrPage?: () => void;
  onScheduleThis?: (prefill: ScheduleThisPrefill) => void;
  transcriptLoaded?: boolean;
}

/**
 * On a child agent: jump back to the main orchestration session (Orca-style).
 */
export function ConnectedOrchestratorBar({
  thread,
  threads,
  archived,
  onOpen,
}: {
  thread: Thread;
  threads: Thread[];
  archived: Thread[];
  onOpen: (id: string) => void;
}) {
  const inMemory = useMemo(() => {
    const byId = new Map<string, Thread>();
    for (const row of threads) byId.set(row.id, row);
    for (const row of archived) if (!byId.has(row.id)) byId.set(row.id, row);
    return connectedOrchestrator(thread, (id) => byId.get(id) ?? null);
  }, [thread, threads, archived]);

  const [fetched, setFetched] = useState<Thread | null>(null);
  const preview = useChatPreview();

  useEffect(() => {
    setFetched(null);
    if (inMemory || isOrchestratorThread(thread) || !thread.parentThreadId?.trim()) return;
    let cancelled = false;
    const byId = new Map<string, Thread>();
    for (const row of threads) byId.set(row.id, row);
    for (const row of archived) if (!byId.has(row.id)) byId.set(row.id, row);
    // Pull missing ancestors (and that orchestrator's quota continuations)
    // into the map, then resolve once with the same walk core uses for wakes.
    const load = async (id: string): Promise<Thread | null> => {
      const hit = byId.get(id);
      if (hit) return hit;
      const row = await window.sideboard.getThreadSlim(id).catch(() => null);
      if (row) byId.set(row.id, row);
      return row;
    };
    void (async () => {
      let currentId: string | null = thread.parentThreadId;
      const seen = new Set<string>([thread.id]);
      for (
        let hop = 0;
        hop < MAX_ORCHESTRATOR_ANCESTOR_HOPS && currentId && !seen.has(currentId);
        hop++
      ) {
        seen.add(currentId);
        const row = await load(currentId);
        if (!row || cancelled) return;
        if (isOrchestratorThread(row)) {
          for (const id of row.quotaContinuationIds ?? []) await load(id);
          break;
        }
        currentId = row.parentThreadId;
      }
      if (cancelled) return;
      setFetched(connectedOrchestrator(thread, (id) => byId.get(id) ?? null));
    })();
    return () => {
      cancelled = true;
    };
  }, [inMemory, thread, threads, archived]);

  const parent = inMemory ?? fetched;
  if (!parent) return null;
  const title = parent.title?.trim() || 'Orchestration';
  const archivedParent = parent.status === 'archived';
  return (
    <div className="child-list is-compact">
      <span className="thread-meta">Main agent</span>
      <button
        type="button"
        className="child-chip"
        aria-label={archivedParent ? `${title} (archived)` : `Back to ${title}`}
        {...preview.trigger(parent.id)}
        onClick={() => onOpen(parent.id)}
      >
        <span className={`dot ${parent.status}`} />
        <span className="child-chip-title">Back to {title}</span>
        {archivedParent ? <span className="thread-meta">archived</span> : null}
      </button>
    </div>
  );
}

function countStatus(threads: Thread[], status: Thread['status']): number {
  return threads.filter((t) => t.status === status).length;
}

/** Small plan badge: prefer a distinct label; if it matches the title, show state. */
function planBadgeLabel(step: AgentsRosterPlanStep | null, title: string): string | null {
  if (!step) return null;
  const label = step.label.trim();
  if (!label) return null;
  if (label === title.trim()) {
    const state = step.state.trim();
    return state || null;
  }
  return label;
}

function chipTooltip(
  child: Thread,
  planStep: AgentsRosterPlanStep | null,
  needsYou: string | null,
  preview: string,
): string {
  const planTitle = planStep
    ? planStep.state
      ? `${planStep.label} · ${planStep.state}`
      : planStep.label
    : null;
  return [
    `Open ${child.title}`,
    planTitle,
    needsYou ?? (preview || null),
    child.queue.length > 0 ? `${child.queue.length} queued` : null,
  ]
    .filter(Boolean)
    .join(' — ');
}

function ChildAgentChip({
  child,
  planStep,
  detail,
  depth = 0,
  onSelect,
}: {
  child: Thread;
  planStep: AgentsRosterPlanStep | null;
  detail: boolean;
  depth?: number;
  onSelect: (id: string) => void;
}) {
  const live = useLiveThread(child.id);
  const previewProps = useChatPreview().trigger(child.id);
  const streaming = child.status === 'running' || child.status === 'queued';
  const block = visibleAgentBlock(child);
  const needsYou = agentsRosterNeedsYouLine(block?.reason, undefined, block?.source);
  const preview = agentsRosterActivityPreview(child, streaming ? live.parts : undefined);
  const badge = planBadgeLabel(planStep, child.title);
  const planTitle = planStep
    ? planStep.state
      ? `${planStep.label} · ${planStep.state}`
      : planStep.label
    : null;

  return (
    <button
      type="button"
      className={`child-chip${block ? ' is-blocked' : ''}${detail ? ' is-detail' : ''}${depth ? ' is-nested' : ''}`}
      style={depth ? ({ '--roster-depth': depth } as CSSProperties) : undefined}
      aria-label={chipTooltip(child, planStep, needsYou, preview)}
      {...previewProps}
      onClick={() => onSelect(child.id)}
    >
      {depth ? <span className="child-chip-fork" aria-hidden>↳</span> : null}
      <span className={`dot ${block ? 'blocked' : child.status}`} aria-hidden />
      {detail ? (
        <span className="child-chip-body">
          <span className="child-chip-top">
            <span className="child-chip-title">{child.title}</span>
            {child.queue.length > 0 ? (
              <span className="thread-meta" title={`${child.queue.length} queued`}>
                q{child.queue.length}
              </span>
            ) : null}
            {badge ? (
              <span className="child-chip-plan" title={planTitle ?? badge}>
                {badge}
              </span>
            ) : null}
          </span>
          {needsYou ? (
            <span className="thread-blocked-reason" title={block?.reason ?? needsYou}>
              {needsYou}
            </span>
          ) : preview ? (
            <span className="child-chip-preview">
              {preview}
            </span>
          ) : null}
        </span>
      ) : (
        <>
          <span className="child-chip-title">{child.title}</span>
          {block ? (
            <span className="child-chip-needs" title={block.reason}>
              {block.source === 'reported' ? 'Blocked' : 'Needs you'}
            </span>
          ) : null}
        </>
      )}
    </button>
  );
}

export function OrchestratorPanel({
  thread,
  childThreads,
  orgThreads,
  worktreeChats,
  onRefresh,
  onSelectChild,
  onShowOrgChart,
  onSelectChat,
  onLeaveThread,
  composerPrefill,
  onComposerPrefillConsumed,
  findChatCmd,
  onFindChatConsumed,
  leftSidebarToggle,
  rightSidebarToggle,
  onOpenThreadLink,
  openUrls,
  openUrl,
  onSelectUrl,
  onCloseUrl,
  onNavigateUrl,
  onShowChat,
  urlPreviewSuspended,
  prPageOpen,
  onSelectPrPage,
  onClosePrPage,
  onScheduleThis, transcriptLoaded,
}: Props) {
  const [orderBoard, setOrderBoard] = useState<OrderBoard | null>(null);
  const [expanded, setExpanded] = useState(false);

  const rosterEpoch = useMemo(
    () =>
      childThreads
        .map((c) => `${c.id}:${c.status}:${c.updatedAt}:${c.agentBlock?.at ?? ''}`)
        .join('|'),
    [childThreads],
  );

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      void window.sideboard
        .listOrder()
        .then((raw) => {
          if (!cancelled) setOrderBoard(coerceOrderBoard(raw));
        })
        .catch(() => {
          if (!cancelled) setOrderBoard(null);
        });
    };
    load();
    // Gate marks / dependency edits update order without changing child fingerprints.
    const offOrder = window.sideboard.onOrderChanged(load);
    return () => {
      cancelled = true;
      offOrder();
    };
  }, [thread.id, rosterEpoch]);

  useEffect(() => {
    setExpanded(false);
  }, [thread.id]);

  const ownerChains: WaterfallChain[] | null = useMemo(() => {
    const owned = ownerPlanBoard(orderBoard, thread.id);
    return owned?.chains ?? null;
  }, [orderBoard, thread.id]);

  const rosterChildren = useMemo(
    () => sortAgentsRosterChildren(childThreads, ownerChains),
    [childThreads, ownerChains],
  );

  // Forks and stack layers sit under the workspace chat they came from.
  const rosterRows = useMemo(() => nestOrgRoster(rosterChildren), [rosterChildren]);

  const planSteps = useMemo(() => {
    const map = new Map<string, AgentsRosterPlanStep | null>();
    for (const c of rosterChildren) {
      map.set(c.id, agentsRosterPlanStep(ownerChains, c));
    }
    return map;
  }, [rosterChildren, ownerChains]);

  // Person asks only — reported notify_orchestrator wakes stay off "Needs you".
  const needsYouCount = useMemo(
    () => rosterChildren.filter((c) => personNeedsYouBlock(c)).length,
    [rosterChildren],
  );
  const blockedCount = useMemo(
    () =>
      rosterChildren.filter((c) => visibleAgentBlock(c)?.source === 'reported').length,
    [rosterChildren],
  );

  const hasDetails = useMemo(
    () =>
      rosterChildren.some((c) => {
        const step = planSteps.get(c.id) ?? null;
        if (step?.label?.trim()) return true;
        // Include reported so coordinator wakes still expand the roster.
        if (visibleAgentBlock(c)) return true;
        return Boolean(agentsRosterActivityPreview(c));
      }),
    [rosterChildren, planSteps],
  );

  const childSummary = useMemo(() => {
    if (rosterChildren.length === 0) return null;
    const running = countStatus(rosterChildren, 'running');
    const queued = countStatus(rosterChildren, 'queued');
    const error = countStatus(rosterChildren, 'error');
    // Needs you / Blocked show as the highlighted chip beside this text, not here too.
    const parts = [
      running ? `${running} running` : null,
      queued ? `${queued} queued` : null,
      error ? `${error} failed` : null,
    ].filter(Boolean);
    return parts.join(' · ');
  }, [rosterChildren]);

  const org = useMemo(() => {
    const roots = buildOrgTree(orgThreads ?? []);
    const node = findOrgNode(roots, thread.id);
    const reportsTo = node?.parentId ? findOrgNode(roots, node.parentId) : null;
    return { node, reportsTo };
  }, [orgThreads, thread.id]);

  const parentQueueCount = thread.queue.length;
  const childList = (
    <div className={`child-list${expanded ? ' is-expanded' : ' is-compact'}`}>
      <div className="child-list-meta">
        {rosterChildren.length > 0 && hasDetails ? (
          <button
            type="button"
            className="child-list-toggle"
            aria-expanded={expanded}
            title={expanded ? 'Hide agent details' : 'Show plan step and last reply'}
            onClick={() => setExpanded((v) => !v)}
          >
            <span className="child-list-caret" aria-hidden>
              {expanded ? '▾' : '▸'}
            </span>
            <span className="thread-meta">
              {rosterChildren.length} agent{rosterChildren.length === 1 ? '' : 's'}
              {childSummary ? ` · ${childSummary}` : ''}
            </span>
            {needsYouCount > 0 ? (
              <span className="child-chip-needs" title="Agents waiting on you">
                {needsYouCount} need{needsYouCount === 1 ? 's' : ''} you
              </span>
            ) : blockedCount > 0 ? (
              <span className="child-chip-needs" title="Agents that notified the orchestrator">
                {blockedCount} blocked
              </span>
            ) : null}
          </button>
        ) : (
          <>
            <span className="thread-meta">Agents</span>
            {rosterChildren.length === 0 ? (
              <span className="thread-meta">
                none yet
              </span>
            ) : (
              childSummary && <span className="thread-meta">{childSummary}</span>
            )}
          </>
        )}
        {parentQueueCount > 0 ? (
          <span
            className="thread-meta"
            title="Follow-ups waiting above the composer — edit, send now, or remove"
          >
            {parentQueueCount} queued
          </span>
        ) : null}
      </div>
      {rosterChildren.length > 0 ? (
        <div className={expanded ? 'child-list-details' : 'child-list-strip'}>
          {rosterRows.map(({ thread: c, depth }) => (
            <ChildAgentChip
              key={c.id}
              child={c}
              planStep={planSteps.get(c.id) ?? null}
              detail={expanded}
              depth={depth}
              onSelect={onSelectChild}
            />
          ))}
        </div>
      ) : null}
    </div>
  );

  return (
    <div className="panel orchestrator-panel">
      <div className="orchestrator-panel-main">
        {/* Orca-style: main agent session stays primary; Agents roster opens a child session. */}
        <ThreadPanel
          key={thread.id}
          thread={thread}
          worktreeChats={worktreeChats}
          onRefresh={onRefresh}
          onSelectChat={onSelectChat}
          onLeaveThread={onLeaveThread}
          composerPrefill={composerPrefill}
          onComposerPrefillConsumed={onComposerPrefillConsumed}
          findChatCmd={findChatCmd}
          onFindChatConsumed={onFindChatConsumed}
          leftSidebarToggle={leftSidebarToggle}
          rightSidebarToggle={rightSidebarToggle}
          onOpenThreadLink={onOpenThreadLink ?? onSelectChild}
          openUrls={openUrls}
          openUrl={openUrl}
          onSelectUrl={onSelectUrl}
          onCloseUrl={onCloseUrl}
          onNavigateUrl={onNavigateUrl}
          onShowChat={onShowChat}
          urlPreviewSuspended={urlPreviewSuspended}
          prPageOpen={prPageOpen}
          onSelectPrPage={onSelectPrPage}
          onClosePrPage={onClosePrPage}
          onScheduleThis={onScheduleThis} transcriptLoaded={transcriptLoaded}
          belowTabs={
            <>
              <OrgChart node={org.node} reportsTo={org.reportsTo} onSelect={onSelectChild} onOpenOrgChart={onShowOrgChart} />
              {childList}
            </>
          }
        />
      </div>
    </div>
  );
}
