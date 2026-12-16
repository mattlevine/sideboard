import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  classifyWorktreeListBadges,
  sidebarParentSelectId,
} from '@sideboard/home-board';
import { worktreeAnchorLabel, workspaceTagsFromGroup } from '@sideboard/worktree-labels';
import type { AcpHarnessId, AgentKind, Autonomy, ThinkingEffort, Thread } from '@sideboard-ai/core';
import { useChatPreview } from '../lib/chat-preview-context';
import { worktreeMainChat } from '../lib/worktree-tabs';
import { loadThreadDefaults } from '../lib/thread-defaults';
import { isChatUnread, unreadWorktreeKey } from '../lib/unread-worktrees';
import { attentionOpenChatId, attentionText, groupAttentionView } from '../lib/attention-view';
import {
  resolveSidebarChatExpanded,
  SIDEBAR_NEST_MIN_CHATS,
  worktreeSidebarMeta,
} from '../lib/sidebar-chat-expand';
import { useWorktreeDirtyStat } from '../lib/worktree-diff-stat';
import { AgentOptionsPicker } from './AgentOptionsPicker';
import type { NewChatTabOptions } from './ChatTabs';
import { ThreadStatusIcon } from './ThreadStatusIcon';
import { WorktreeEditCard } from './WorktreeEditCard';
import { WorktreeNestedChats } from './WorktreeNestedChats';
import { IssueBlockedLine, WorktreePrBadges } from './WorktreePrBadges';
import { WorkspaceTagEditor, WorkspaceTags } from './WorkspaceTags';

function TagIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M2.2 3.4A1.2 1.2 0 0 1 3.4 2.2h3.7c.32 0 .62.13.85.35l5.5 5.5a1.2 1.2 0 0 1 0 1.7l-3.7 3.7a1.2 1.2 0 0 1-1.7 0l-5.5-5.5a1.2 1.2 0 0 1-.35-.85V3.4z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
      />
      <circle cx="5.3" cy="5.3" r="0.9" fill="currentColor" />
    </svg>
  );
}

export function WorktreeSidebarRow({
  primary,
  group,
  worktreeLabel,
  active,
  selected,
  selectedId,
  archiving,
  unread,
  githubLogin,
  reviewLabel,
  onSelect,
  onParentClick,
  onActiveClick,
  showArchive,
  onRequestArchive,
  onOpenPr,
  onMarkUnread,
  onRenameChat,
  onCloseChat,
  onAddAgent,
  onSetTags,
  onFilterTag,
  selectedTags,
  onNewOrchestration,
  multiSelected,
  groupKey,
  nestedChatBadge,
  arrangeNestedChats,
  titleAction,
}: {
  primary: Thread;
  group: Thread[];
  worktreeLabel: string;
  active: boolean;
  selected: boolean;
  selectedId: string | null;
  archiving: boolean;
  unread: boolean;
  githubLogin?: string | null;
  reviewLabel?: string | null;
  onSelect: (id: string, multi: boolean) => void;
  /** Plain click on the parent row, instead of opening its chat. */
  onParentClick?: () => void;
  /** Plain click on the workspace that is already open. */
  onActiveClick?: () => void;
  showArchive?: boolean;
  onRequestArchive?: (chats: Thread[]) => void;
  onOpenPr?: (threadId: string) => void;
  onMarkUnread?: (thread: Thread) => void;
  onRenameChat?: (id: string, title: string) => void;
  onCloseChat?: (thread: Thread) => void;
  onAddAgent?: (fromThreadId: string, opts: NewChatTabOptions) => void;
  onSetTags?: (tags: string[]) => void;
  onFilterTag?: (tag: string) => void;
  /** Tags currently included in the sidebar filter. */
  selectedTags?: string[];
  /** Orchestration parent +: open the create-orchestrator modal. */
  onNewOrchestration?: () => void;
  multiSelected: Set<string>;
  /** Override tab-order / last-chat key (orchestration uses the global workspace id). */
  groupKey?: string;
  /** Extra badge on each nested chat row (orchestrators: count + most urgent status). */
  nestedChatBadge?: (chat: Thread) => ReactNode;
  /** Re-order / indent nested chat rows (Orchestration: sub-orchestrators under their parent). */
  arrangeNestedChats?: (ordered: Thread[]) => Array<{ thread: Thread; depth: number }>;
  /** Always-visible control right after the row label (Orchestration: open the org chart). */
  titleAction?: ReactNode;
}) {
  const [gitCardOpen, setGitCardOpenState] = useState(false);
  const [collapsedWhileSelected, setCollapsedWhileSelected] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [tagEditorOpen, setTagEditorOpen] = useState(false);
  const tagBtnRef = useRef<HTMLButtonElement>(null);
  const [addDefaults, setAddDefaults] = useState<{
    agent: AgentKind;
    acpHarness?: AcpHarnessId | null;
    model: string | null;
    autonomy: Autonomy;
    effort: ThinkingEffort;
    fast: boolean;
  }>({
    agent: 'claude',
    model: null,
    autonomy: 'full',
    effort: 'high',
    fast: false,
  });
  const rowRef = useRef<HTMLDivElement>(null);
  const gitCloseTimer = useRef<number | null>(null);
  const { stat, loaded } = useWorktreeDirtyStat(
    primary.id,
    primary.worktreePath,
    primary.status,
    primary.repoPath,
  );

  function clearTimer(ref: { current: number | null }) {
    if (ref.current != null) {
      window.clearTimeout(ref.current);
      ref.current = null;
    }
  }

  function setGitCardOpen(next: boolean) {
    clearTimer(gitCloseTimer);
    if (next) {
      setGitCardOpenState(true);
      return;
    }
    gitCloseTimer.current = window.setTimeout(() => {
      setGitCardOpenState(false);
      gitCloseTimer.current = null;
    }, 120);
  }

  /** A click opened the workspace's chat (or PR): hide the card now so it does not cover it. */
  function closeGitCardNow() {
    clearTimer(gitCloseTimer);
    setGitCardOpenState(false);
  }

  useEffect(() => {
    return () => {
      clearTimer(gitCloseTimer);
    };
  }, []);

  useEffect(() => {
    if (!active) setCollapsedWhileSelected(false);
  }, [active]);

  const orch = primary.sourceType === 'orchestration';
  const preview = useChatPreview();
  const chatPreviewProps = orch ? preview.trigger(primary.id, { prefer: 'right' }) : {};
  const dirty = !orch && loaded && Boolean(stat?.dirty);
  // One attention state for the row (docs/system/attention.md): glyph, stripe and reason line.
  const state = groupAttentionView(group, { active, selectedId });
  const urgent = state.attention === 'needs_input' || state.attention === 'failed';
  // Same badge as this row's title pill; the workspace card and each chat's hover card show it too.
  const prBadge =
    classifyWorktreeListBadges(group, githubLogin ?? '', reviewLabel ?? '', { closed: true })[0] ?? null;
  const expandKey = groupKey?.trim() || unreadWorktreeKey(primary);
  const nestMin = orch ? 1 : SIDEBAR_NEST_MIN_CHATS;
  const expanded = resolveSidebarChatExpanded({
    chatCount: group.length,
    selected: active,
    collapsedWhileSelected,
    minChats: nestMin,
  });
  const anchor = orch ? null : worktreeAnchorLabel(group);
  const parentTitle = orch ? worktreeLabel : (anchor?.title || worktreeLabel);
  const branchLine = !orch ? (anchor?.subtitle ?? null) : null;
  const metaLine = worktreeSidebarMeta({
    // The workspace's agent, not whichever chat was opened last.
    agent: (worktreeMainChat(group) ?? primary).agent,
    chatCount: group.length,
    branch: branchLine,
    port: orch ? null : (group.find((t) => t.devPort != null)?.devPort ?? null),
    archiving,
  });
  const showChevron = active && !archiving && group.length >= nestMin;
  const showMetaRow = Boolean(metaLine) || showChevron;
  const showNewOrch = orch && Boolean(onNewOrchestration) && !archiving;
  const showAddAgent = Boolean(onAddAgent) && !orch && !archiving;
  const showWorktreeActions = showArchive || showAddAgent || showNewOrch;

  function requestArchive() {
    if (!onRequestArchive) return;
    if (orch) {
      onRequestArchive(group);
      return;
    }
    void window.sideboard
      .listWorktreeChats(primary.id)
      .then(onRequestArchive)
      .catch(alert);
  }

  function toggleExpanded(e: { stopPropagation(): void }) {
    e.stopPropagation();
    setCollapsedWhileSelected((was) => !was);
  }

  async function openAddAgent() {
    setGitCardOpen(false);
    const defaults = await loadThreadDefaults();
    setAddDefaults({
      agent: defaults.agent,
      acpHarness: defaults.agent === 'acp' ? (defaults.acpHarness ?? 'gemini') : null,
      model: defaults.model,
      autonomy: defaults.autonomy,
      effort: defaults.effort,
      fast: defaults.fast,
    });
    setAddOpen(true);
  }

  return (
    <div
      className={`worktree-card${expanded ? ' is-expanded' : ''}${
        selected ? ' is-selected' : ''
      }`}
    >
      <div
        ref={rowRef}
        className={`thread-item worktree-parent${expanded ? ' is-open' : ''}${
          active && !expanded ? ' active' : ''
        }${archiving ? ' archiving' : ''}${unread ? ' unread' : ''}${
          state.attention === 'needs_input' ? ' is-blocked' : state.attention === 'failed' ? ' is-failed' : ''
        }${gitCardOpen ? ' has-hover-card' : ''}`}
        aria-busy={archiving}
        {...chatPreviewProps}
        onMouseEnter={(e) => {
          if (orch) chatPreviewProps.onMouseEnter?.(e);
          else if (!addOpen && !tagEditorOpen) setGitCardOpen(true);
        }}
        onMouseLeave={() => {
          if (orch) chatPreviewProps.onMouseLeave?.();
          else setGitCardOpen(false);
        }}
        onClick={(e) => {
          if (archiving) return;
          // Opening the workspace's chat: hide the git hover card at once so it does not cover it.
          if (!orch) closeGitCardNow();
          const additive = e.metaKey || e.ctrlKey || e.shiftKey;
          if (onParentClick && !additive) {
            onParentClick();
            return;
          }
          if (active && !additive) {
            if (onActiveClick) {
              onActiveClick();
              return;
            }
            // Conductor-style: clicking the open workspace jumps to its oldest unread chat.
            const nextUnread = [...group]
              .filter((t) => t.id !== selectedId && isChatUnread(t, { active: false }))
              .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))[0];
            if (nextUnread) onSelect(nextUnread.id, false);
            else if (collapsedWhileSelected) setCollapsedWhileSelected(false);
            return;
          }
          // A closed row opens the chat behind its state (the one that failed or asks), not a healthy sibling.
          onSelect(active ? sidebarParentSelectId(group, primary.id, { active }) : attentionOpenChatId(state, primary.id), additive);
        }}
        onContextMenu={(e) => {
          if (!onMarkUnread || archiving) return;
          e.preventDefault();
          onMarkUnread(primary);
        }}
      >
        <div className="worktree-parent-main">
          {archiving ? (
            <span className="thread-archive-spinner" aria-hidden />
          ) : (
            <ThreadStatusIcon
              state={state}
              dirty={dirty}
              dirtyLoaded={loaded}
              additions={stat?.additions ?? 0}
              deletions={stat?.deletions ?? 0}
            />
          )}
          <div className="thread-item-body">
            <div className="thread-title" title={parentTitle}>
              <span className="thread-title-text">{parentTitle}</span>
              {titleAction}
              {primary.cowboy ? <span className="board-badge">cowboy</span> : null}
              {orch ? null : (
                <WorktreePrBadges
                  group={group}
                  viewerLogin={githubLogin}
                  reviewLabel={reviewLabel}
                  showClosed
                />
              )}
            </div>
            <IssueBlockedLine group={group} />
            {urgent && state.reason ? (
              <div className="thread-blocked-reason" title={attentionText(state)}>
                {state.reason}
              </div>
            ) : null}
            {showMetaRow ? (
              <div className="worktree-agents-row">
                {metaLine ? <div className="thread-meta">{metaLine}</div> : null}
                {showChevron ? (
                  <button
                    type="button"
                    className={`worktree-expand${expanded ? ' is-open' : ''}`}
                    aria-label={expanded ? 'Collapse agents' : 'Expand agents'}
                    aria-expanded={expanded}
                    onClick={toggleExpanded}
                  >
                    {expanded ? '▾' : '▸'}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          {!archiving && (showWorktreeActions || onSetTags) ? (
            <div
              className={`worktree-row-actions${addOpen || tagEditorOpen ? ' is-open' : ''}`}
              onClick={(e) => e.stopPropagation()}
            >
              {onSetTags && !orch ? (
                <button
                  ref={tagBtnRef}
                  type="button"
                  className="icon-btn worktree-tag-btn"
                  aria-label={`Edit tags for ${parentTitle}`}
                  aria-expanded={tagEditorOpen}
                  title="Tags"
                  onClick={() => {
                    setGitCardOpen(false);
                    setTagEditorOpen((open) => !open);
                  }}
                >
                  <TagIcon />
                </button>
              ) : null}
              {showArchive ? (
                <button
                  type="button"
                  className="icon-btn worktree-remove-btn"
                  aria-label={`Archive ${parentTitle}`}
                  title="Archive"
                  onClick={requestArchive}
                >
                  ▤
                </button>
              ) : null}
              {showAddAgent ? (
                <button
                  type="button"
                  className="icon-btn worktree-add-agent-btn"
                  aria-label={`Add agent to ${parentTitle}`}
                  title="Add agent"
                  onClick={() => void openAddAgent()}
                >
                  +
                </button>
              ) : null}
              {showNewOrch ? (
                <button
                  type="button"
                  className="icon-btn worktree-add-agent-btn"
                  aria-label="New orchestrator"
                  title="New orchestrator"
                  onClick={() => onNewOrchestration?.()}
                >
                  +
                </button>
              ) : null}
            </div>
          ) : null}
          {!archiving && !orch ? (
            <WorktreeEditCard
              open={gitCardOpen}
              anchorRef={rowRef}
              thread={primary}
              group={group}
              label={parentTitle}
              chatOrderKey={expandKey}
              state={state}
              prBadge={prBadge}
              dirty={dirty}
              loaded={loaded}
              additions={stat?.additions ?? 0}
              deletions={stat?.deletions ?? 0}
              onOpen={() => {
                closeGitCardNow();
                onSelect(primary.id, false);
              }}
              onOpenPr={() => {
                closeGitCardNow();
                onOpenPr?.(primary.id);
              }}
              onKeepOpen={setGitCardOpen}
            />
          ) : null}
        </div>
        {!orch ? (
          <WorkspaceTags
            tags={workspaceTagsFromGroup(group)}
            onFilter={onFilterTag}
            selectedTags={selectedTags}
          />
        ) : null}
      </div>
      {!orch && onSetTags ? (
        <WorkspaceTagEditor
          open={tagEditorOpen}
          tags={workspaceTagsFromGroup(group)}
          anchorRef={tagBtnRef}
          onChange={onSetTags}
          onClose={() => setTagEditorOpen(false)}
        />
      ) : null}
      <AgentOptionsPicker
        open={addOpen}
        value={addDefaults}
        title="Add agent"
        confirmLabel="Add agent"
        onClose={() => setAddOpen(false)}
        onApply={(next) => {
          onAddAgent?.(primary.id, {
            agent: next.agent,
            acpHarness: next.acpHarness,
            model: next.model,
            autonomy: next.autonomy,
            effort: next.effort,
            fast: next.fast,
          });
        }}
      />
      {expanded ? (
        <WorktreeNestedChats
          chats={group}
          worktreeKey={expandKey}
          parentTitle={parentTitle}
          selectedId={selectedId}
          active={active}
          multiSelected={multiSelected}
          onSelect={onSelect}
          onMarkUnread={onMarkUnread}
          onRenameChat={onRenameChat}
          onCloseChat={onCloseChat}
          renderBadge={nestedChatBadge}
          arrange={arrangeNestedChats}
          prBadge={prBadge}
        />
      ) : null}
    </div>
  );
}
