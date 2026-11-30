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
import { visibleAgentBlock } from '../lib/home-board';
import { useLiveThread } from '../lib/live-paint-context';
import { connectedOrchestrator } from '../lib/connected-orchestrator';
import { isGlobalThread, isOrchestratorThread } from '../lib/global-workspace';
import type { ScheduleThisPrefill } from '../lib/schedule-this';
import { ThreadPanel } from './ThreadPanel';

interface Props {
  thread: Thread;
  childThreads: Thread[];
  worktreeChats: Thread[];
  onRefresh: () => void;
  onSelectChild: (id: string) => void;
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
}

const chipBodyStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 2,
  minWidth: 0,
  textAlign: 'left',
  maxWidth: 260,
};

const chipStyle: CSSProperties = {
  alignItems: 'flex-start',
  height: 'auto',
  borderRadius: 12,
  paddingTop: 6,
  paddingBottom: 6,
  maxWidth: 300,
};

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

  useEffect(() => {
    setFetched(null);
    if (inMemory || isOrchestratorThread(thread) || !thread.parentThreadId?.trim()) return;
    let cancelled = false;
    const byId = new Map<string, Thread>();
    for (const row of threads) byId.set(row.id, row);
    for (const row of archived) if (!byId.has(row.id)) byId.set(row.id, row);
    void (async () => {
      let currentId: string | null = thread.parentThreadId;
      const seen = new Set<string>([thread.id]);
      for (let hop = 0; hop < 6 && currentId && !seen.has(currentId); hop++) {
        seen.add(currentId);
        const row =
          byId.get(currentId) ??
          (await window.sideboard.getThreadSlim(currentId).catch(() => null));
        if (!row || cancelled) return;
        byId.set(row.id, row);
        if (isOrchestratorThread(row)) {
          if (!cancelled) setFetched(row);
          return;
        }
        currentId = row.parentThreadId;
      }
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
    <div className="child-list">
      <span className="thread-meta">Main agent</span>
      <button
        type="button"
        className="child-chip"
        title={archivedParent ? `${title} (archived)` : `Back to ${title}`}
        onClick={() => onOpen(parent.id)}
      >
        <span className={`dot ${parent.status}`} />
        Back to {title}
        {archivedParent ? <span className="thread-meta">archived</span> : null}
      </button>
    </div>
  );
}

function countStatus(threads: Thread[], status: Thread['status']): number {
  return threads.filter((t) => t.status === status).length;
}

function ChildAgentChip({
  child,
  planStep,
  onSelect,
}: {
  child: Thread;
  planStep: AgentsRosterPlanStep | null;
  onSelect: (id: string) => void;
}) {
  const live = useLiveThread(child.id);
  const streaming = child.status === 'running' || child.status === 'queued';
  const block = visibleAgentBlock(child);
  const needsYou = agentsRosterNeedsYouLine(block?.reason);
  const preview = agentsRosterActivityPreview(child, streaming ? live.parts : undefined);
  const activity = needsYou ?? preview;
  const planLine = planStep
    ? planStep.state
      ? `${planStep.label} · ${planStep.state}`
      : planStep.label
    : null;
  const titleBits = [
    child.title,
    planLine,
    needsYou ?? (preview || null),
    child.queue.length > 0 ? `${child.queue.length} queued` : null,
  ].filter(Boolean);
  return (
    <button
      type="button"
      className={`child-chip${block ? ' is-blocked' : ''}`}
      style={{
        ...chipStyle,
        ...(block ? { boxShadow: 'inset 3px 0 0 var(--blocked)' } : null),
      }}
      title={`Open ${titleBits.join(' — ')}`}
      onClick={() => onSelect(child.id)}
    >
      <span
        className={`dot ${block ? 'blocked' : child.status}`}
        title={block?.reason ?? child.status}
        style={{ marginTop: 4 }}
      />
      <span style={chipBodyStyle}>
        <span>
          {child.title}
          {child.queue.length > 0 ? (
            <span className="thread-meta" title={`${child.queue.length} queued`}>
              {' '}
              · q{child.queue.length}
            </span>
          ) : null}
        </span>
        {planLine ? (
          <span className="thread-meta" title={planLine}>
            {planLine}
          </span>
        ) : null}
        {needsYou ? (
          <span className="thread-blocked-reason" title={block?.reason ?? needsYou}>
            {needsYou}
          </span>
        ) : preview ? (
          <span className="thread-meta" title={preview}>
            {preview}
          </span>
        ) : null}
      </span>
    </button>
  );
}

export function OrchestratorPanel({
  thread,
  childThreads,
  worktreeChats,
  onRefresh,
  onSelectChild,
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
  onScheduleThis,
}: Props) {
  const global = isGlobalThread(thread);
  const [orderBoard, setOrderBoard] = useState<OrderBoard | null>(null);

  const rosterEpoch = useMemo(
    () =>
      childThreads
        .map((c) => `${c.id}:${c.status}:${c.updatedAt}:${c.agentBlock?.at ?? ''}`)
        .join('|'),
    [childThreads],
  );

  useEffect(() => {
    let cancelled = false;
    void window.sideboard
      .listOrder()
      .then((raw) => {
        if (!cancelled) setOrderBoard(coerceOrderBoard(raw));
      })
      .catch(() => {
        if (!cancelled) setOrderBoard(null);
      });
    return () => {
      cancelled = true;
    };
  }, [thread.id, rosterEpoch]);

  const ownerChains: WaterfallChain[] | null = useMemo(() => {
    const owned = ownerPlanBoard(orderBoard, thread.id);
    return owned?.chains ?? null;
  }, [orderBoard, thread.id]);

  const rosterChildren = useMemo(
    () => sortAgentsRosterChildren(childThreads, ownerChains),
    [childThreads, ownerChains],
  );

  const planSteps = useMemo(() => {
    const map = new Map<string, AgentsRosterPlanStep | null>();
    for (const c of rosterChildren) {
      map.set(c.id, agentsRosterPlanStep(ownerChains, c));
    }
    return map;
  }, [rosterChildren, ownerChains]);

  const childSummary = useMemo(() => {
    if (rosterChildren.length === 0) return null;
    const running = countStatus(rosterChildren, 'running');
    const queued = countStatus(rosterChildren, 'queued');
    const idle = countStatus(rosterChildren, 'idle');
    const error = countStatus(rosterChildren, 'error');
    const needsYou = rosterChildren.filter((c) => visibleAgentBlock(c)).length;
    const parts = [
      running ? `${running} running` : null,
      queued ? `${queued} queued` : null,
      idle ? `${idle} idle` : null,
      error ? `${error} error` : null,
      needsYou ? `${needsYou} need${needsYou === 1 ? 's' : ''} you` : null,
    ].filter(Boolean);
    return parts.length
      ? parts.join(' · ')
      : `${rosterChildren.length} agent${rosterChildren.length === 1 ? '' : 's'}`;
  }, [rosterChildren]);

  const parentQueueCount = thread.queue.length;
  const childList = (
    <div className="child-list">
      <span className="thread-meta">Agents</span>
      {rosterChildren.length === 0 ? (
        <span className="thread-meta">
          {global ? '(spawn via Sideboard MCP)' : '(none yet)'}
        </span>
      ) : (
        childSummary && <span className="thread-meta">{childSummary}</span>
      )}
      {parentQueueCount > 0 ? (
        <span
          className="thread-meta"
          title="Follow-ups waiting above the composer — edit, send now, or remove"
        >
          {parentQueueCount} queued
        </span>
      ) : null}
      {rosterChildren.map((c) => (
        <ChildAgentChip
          key={c.id}
          child={c}
          planStep={planSteps.get(c.id) ?? null}
          onSelect={onSelectChild}
        />
      ))}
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
          onScheduleThis={onScheduleThis}
          belowTabs={childList}
        />
      </div>
    </div>
  );
}
