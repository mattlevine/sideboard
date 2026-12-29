import {
  useEffect,
  useMemo,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from 'react';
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
import { ATTENTION_LABEL, chatAttention, countAttention, visibleAgentBlock } from '../lib/home-board';
import { chatAttentionView } from '../lib/attention-view';
import { isPrOwnerChat } from '../lib/pr-owner-chats';
import { ThreadStatusIcon } from './ThreadStatusIcon';
import { useLiveThread } from '../lib/live-paint-context';
import { useChatPreview } from '../lib/chat-preview-context';
import type { ScheduleThisPrefill } from '../lib/schedule-this';
import { ownedPlanPane } from '../lib/live-waterfall';
import { ThreadPanel } from './ThreadPanel';
import { fleetEntryState, OrgChart } from './OrgChart';
import { buildOrgTree, findOrgNode, nestOrgRoster } from '../lib/org-chart';
import { CloudMark } from './CloudMark';

/** The file viewer's props, handed through to the chat's ThreadPanel. */
type FilePaneProps = Pick<
  ComponentProps<typeof ThreadPanel>,
  'openFilePath' | 'openFileReveal' | 'openFiles' | 'openFileView' | 'onSelectFile' | 'onCloseFile'
>;

interface Props extends FilePaneProps {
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
  // The chip's glyph, stripe and word are the chat's attention state; a reported wake is the orchestrator's, shown neutral.
  const state = chatAttentionView(child);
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
      className={`child-chip${state.attention === 'needs_input' ? ' is-blocked' : state.attention === 'failed' ? ' is-failed' : ''}${detail ? ' is-detail' : ''}${depth ? ' is-nested' : ''}`}
      style={depth ? ({ '--roster-depth': depth } as CSSProperties) : undefined}
      aria-label={chipTooltip(child, planStep, needsYou, preview)}
      {...previewProps}
      onClick={() => onSelect(child.id)}
    >
      {depth ? <span className="child-chip-fork" aria-hidden>↳</span> : null}
      <ThreadStatusIcon state={state} />
      {detail ? (
        <span className="child-chip-body">
          <span className="child-chip-top">
            <span className="child-chip-title">{child.title}</span>
            <CloudMark state={state} />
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
          {state.attention === 'needs_input' || state.attention === 'failed' ? (
            <span className={`child-chip-needs is-${state.attention}`} title={state.reason}>
              {ATTENTION_LABEL[state.attention]}
            </span>
          ) : block?.source === 'reported' ? (
            <span className="child-chip-needs is-neutral" title={block.reason}>
              Blocked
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
  onScheduleThis,
  ...filePaneProps
}: Props) {
  const [orderBoard, setOrderBoard] = useState<OrderBoard | null | undefined>(undefined);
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

  // The plan this chat owns (opens with it; the header Plan button); undefined until the board loads.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once per board, not per turn
  const planPane = useMemo(() => (orderBoard === undefined ? undefined : ownedPlanPane(orderBoard, thread)), [orderBoard, thread.id]);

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

  // One attention model (docs/system/attention.md): reported notify_orchestrator wakes are not "needs input".
  const counts = useMemo(
    () => countAttention(rosterChildren.map((c) => chatAttention(c, { prOwner: isPrOwnerChat(c.id) }).attention)),
    [rosterChildren],
  );
  const needsYouCount = counts.needs_input;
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
    // Needs input shows as the highlighted chip beside this text, not here too.
    const parts = [
      counts.working ? `${counts.working} working` : null,
      counts.failed ? `${counts.failed} failed` : null,
    ].filter(Boolean);
    return parts.join(' · ');
  }, [rosterChildren, counts]);

  const org = useMemo(() => {
    const roots = buildOrgTree(orgThreads ?? []);
    const node = findOrgNode(roots, thread.id);
    const reportsTo = node?.parentId ? findOrgNode(roots, node.parentId) : null;
    return { node, reportsTo };
  }, [orgThreads, thread.id]);

  // The org chart's rows read each chat's attention state, not the fleet's urgency.
  const orgStateOf = useMemo(() => {
    const byId = new Map((orgThreads ?? []).map((t) => [t.id, t]));
    return (entry: Parameters<typeof fleetEntryState>[0]) => {
      const chat = byId.get(entry.id);
      return chat ? chatAttentionView(chat) : fleetEntryState(entry);
    };
  }, [orgThreads]);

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
              <span className="child-chip-needs" title="Agents waiting on your input">
                {needsYouCount} need{needsYouCount === 1 ? 's' : ''} input
              </span>
            ) : blockedCount > 0 ? (
              <span className="child-chip-needs is-neutral" title="Agents that notified the orchestrator">
                {blockedCount} blocked
              </span>
            ) : null}
          </button>
        ) : (
          <>
            <span className="thread-meta">Agents</span>
            {childSummary && <span className="thread-meta">{childSummary}</span>}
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
          {...filePaneProps}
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
          onScheduleThis={onScheduleThis} planPane={planPane}
          belowTabs={
            <>
              <OrgChart node={org.node} reportsTo={org.reportsTo} onSelect={onSelectChild} onOpenOrgChart={onShowOrgChart} stateOf={orgStateOf} />
              {/* No row until this orchestrator has workspace agents or queued follow-ups;
                  its sub-orchestrators are in the org chart and the sidebar tree. */}
              {rosterChildren.length > 0 || parentQueueCount > 0 ? childList : null}
            </>
          }
        />
      </div>
    </div>
  );
}
