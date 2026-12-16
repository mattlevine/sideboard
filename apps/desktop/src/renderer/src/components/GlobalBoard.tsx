import { useMemo, useState, type ReactNode } from 'react';
import type { OrchestratorRuntime, Thread, Workspace } from '@sideboard-ai/core';
import { normalizeWorktreePath, worktreeDisplayLabelForGroup } from '@sideboard/worktree-labels';
import {
  BOARD_COLUMN_DEFS,
  BOARD_PAGE_SIZE,
  classifyWorktreeColumn,
  DEFAULT_WORKTREE_SORT,
  groupHomeBoardWorktrees,
  isHomeBoardThread,
  listNeedsYouChats,
  needsYouReviewChatId,
  visiblePage,
  worktreeMatchesOwnership,
  reviewLabelForRepo,
  type BoardColumnId,
  type BoardOwnershipFilter,
  type NeedsYouReviewPr,
  type WorktreeSortMode,
  countAttention,
} from '../lib/home-board';
import { boardMetaParts, chatAttentionView } from '../lib/attention-view';
import { useChatSeenEpoch } from '../lib/unread-worktrees';
import { SidebarViewMenu } from './SidebarViewMenu';
import { NeedsYouList } from './NeedsYouList';
import { WorktreeCard } from './BoardWorktreeCard';
import { RefreshIcon } from './Icons';
import { ConfirmDialog } from './ConfirmDialog';
import { pullNeedsYouReviews, useNeedsYouReviews, useNeedsYouSignInCount } from '../lib/needs-you-reviews';
import type { CreateRequestMode } from '../lib/create-route';

interface Props {
  threads: Thread[];
  /** Parent lookups only (a continued sub-orchestrator's earlier self is archived). */
  archived?: Thread[];
  workspaces?: Workspace[];
  runtime: OrchestratorRuntime | null;
  /** Last-opened chat — wrapper click reopens that tab when it belongs to the card. */
  selectedId?: string | null;
  onOpenThread: (id: string) => void;
  /** Workspace created from a review row — same focus path as Create. */
  onCreatedThread: (thread: Thread) => void;
  onAddToBoard: () => void;
  /** New orchestration asks for `orchestration`: a request to the Lead, not the create-orchestrator dialog. */
  onNew: (repoPath?: string, mode?: CreateRequestMode) => void;
  onRefresh: () => void;
  onArchive: (ids: string[], meta?: { title?: string; removesWorktree?: boolean }) => void | Promise<void>;
  archivingIds?: Set<string>;
  worktreeSort?: WorktreeSortMode;
  onWorktreeSortChange?: (mode: WorktreeSortMode) => void;
  ownership?: BoardOwnershipFilter;
  onOwnershipChange?: (filter: BoardOwnershipFilter) => void;
  githubLogin?: string | null;
  projectReviewLabels?: Record<string, string>;
  leftSidebarToggle?: ReactNode;
  /** Show the Needs you list (sidebar → Needs you) instead of the Board columns. */
  needsYouOpen?: boolean;
}

const NO_ARCHIVED: Thread[] = [];

export function GlobalBoard({
  threads,
  archived = NO_ARCHIVED,
  workspaces = [],
  runtime,
  selectedId = null,
  onOpenThread,
  onCreatedThread,
  onAddToBoard,
  onNew,
  onRefresh,
  onArchive,
  archivingIds = new Set(),
  worktreeSort = DEFAULT_WORKTREE_SORT,
  onWorktreeSortChange,
  ownership = 'all',
  onOwnershipChange,
  githubLogin = null,
  projectReviewLabels = {},
  leftSidebarToggle,
  needsYouOpen = false,
}: Props) {
  const [shownByCol, setShownByCol] = useState<Partial<Record<BoardColumnId, number>>>({});
  const [archiveMergedOpen, setArchiveMergedOpen] = useState(false);
  const reviews = useNeedsYouReviews();

  const allWorktrees = useMemo(
    () =>
      groupHomeBoardWorktrees(
        threads.filter((t) => t.status !== 'archived' && isHomeBoardThread(t)),
        worktreeSort,
      ),
    [threads, worktreeSort],
  );

  const worktrees = useMemo(
    () =>
      allWorktrees.filter((group) =>
        worktreeMatchesOwnership(group, ownership, githubLogin ?? ''),
      ),
    [allWorktrees, ownership, githubLogin],
  );

  const byColumn = useMemo(() => {
    const map = {
      new: [] as Thread[][], draft: [] as Thread[][], review: [] as Thread[][],
      approved: [] as Thread[][], done: [] as Thread[][],
    };
    for (const group of worktrees) {
      // null: PR closed without merging. Off the board; the sidebar labels it Closed.
      const col = classifyWorktreeColumn(group);
      if (col === 'new' || col === 'draft' || col === 'review' || col === 'approved' || col === 'done') {
        map[col].push(group);
      }
    }
    return map;
  }, [worktrees]);

  const needsYouRows = useMemo(() => listNeedsYouChats(threads, archived), [threads, archived]);
  const reviewRows = useMemo(
    () =>
      reviews.prs.map((pr): NeedsYouReviewPr => ({
        ...pr,
        chatId: needsYouReviewChatId(pr, threads),
      })),
    [reviews.prs, threads],
  );
  // Assistant sign-ins and MCP Reconnects sit above the inbox (NeedsYouList) and count here like the sidebar badge.
  const needsYouCount = needsYouRows.length + reviewRows.length + useNeedsYouSignInCount();

  const seenEpoch = useChatSeenEpoch();
  // Header counts every live chat's attention state, in the same words as Needs you
  // and the sidebar (docs/system/attention.md). Run slots stay in the tooltip.
  const counts = useMemo(
    () => countAttention(threads.map((t) => chatAttentionView(t).attention)),
    [threads, seenEpoch],
  );

  // Cards on the board, so a closed-unmerged workspace (in no column) is not counted.
  const worktreeCount = Object.values(byColumn).reduce((n, groups) => n + groups.length, 0);
  const boardMeta = boardMetaParts(counts, worktreeCount).map((part, i) => (
    <span key={part.text}>
      {i > 0 ? ' · ' : null}
      <span className={part.tone ? `board-meta-${part.tone}` : undefined}>{part.text}</span>
    </span>
  ));
  const hasBoardContent = allWorktrees.length > 0;

  function shownFor(col: BoardColumnId): number {
    return shownByCol[col] ?? BOARD_PAGE_SIZE;
  }

  function showMore(col: BoardColumnId) {
    setShownByCol((prev) => ({
      ...prev,
      [col]: (prev[col] ?? BOARD_PAGE_SIZE) + BOARD_PAGE_SIZE,
    }));
  }

  function countLabel(visible: number, total: number): string {
    if (total <= visible) return String(total);
    return `${visible} of ${total}`;
  }

  function archiveGroup(group: Thread[]): Promise<void> {
    const primary = group[0];
    if (!primary) return Promise.resolve();
    return Promise.resolve(
      onArchive(group.map((t) => t.id), {
        title: worktreeDisplayLabelForGroup(group),
        removesWorktree: !primary.cowboy,
      }),
    );
  }

  function requestArchive(group: Thread[]) {
    void archiveGroup(group).catch((err: unknown) => {
      window.alert(err instanceof Error ? err.message : String(err));
    });
  }

  /** One action for the whole Merged column instead of a button on every card. */
  async function archiveAllMerged() {
    setArchiveMergedOpen(false);
    for (const group of byColumn.done) {
      if (group.some((t) => archivingIds.has(t.id))) continue;
      try {
        await archiveGroup(group);
      } catch (err) {
        window.alert(err instanceof Error ? err.message : String(err));
        return;
      }
    }
  }

  return (
    <section className="panel board">
      {leftSidebarToggle && (
        <div className="board-chrome">
          {leftSidebarToggle}
          <div className="board-chrome-spacer" />
        </div>
      )}
      <div className="panel-header">
        <h2>{needsYouOpen ? 'Needs you' : 'Board'}</h2>
        <span
          className="thread-meta"
          title={
            !needsYouOpen && runtime
              ? `Up to ${runtime.maxConcurrent} agents run at once (Settings → Agents)`
              : undefined
          }
        >
          {needsYouOpen
            ? needsYouCount === 0
              ? reviews.ready
                ? 'Nothing waiting'
                : 'Checking reviews…'
              : null
            : boardMeta}
        </span>
        <div className="actions">
          {!needsYouOpen ? (
            // Same Show + Sort control as the sidebar's Projects header (one Display control, Linear-style).
            <SidebarViewMenu
              ownership={ownership}
              onOwnershipChange={onOwnershipChange}
              sort={worktreeSort}
              onSortChange={onWorktreeSortChange}
              githubLogin={githubLogin}
            />
          ) : null}
          <button
            type="button"
            className="icon-btn"
            title="Refresh workspaces and reviews"
            aria-label="Refresh workspaces and reviews"
            onClick={() => {
              onRefresh();
              pullNeedsYouReviews(true);
            }}
          >
            <RefreshIcon />
          </button>
          {needsYouOpen ? null : (
            <>
              <button
                type="button"
                className="toolbar-ghost-btn"
                onClick={() => onNew(undefined, 'orchestration')}
                title="Start an orchestration agent that runs several workspaces"
              >
                New orchestration
              </button>
              {hasBoardContent ? (
                <button
                  type="button"
                  className="primary"
                  onClick={onAddToBoard}
                  title="Create a workspace from a ticket, PR, or branch"
                >
                  Add to Board
                </button>
              ) : null}
            </>
          )}
        </div>
      </div>

      {needsYouOpen ? (
        <NeedsYouList
          rows={needsYouRows}
          reviews={reviewRows}
          reviewsReady={reviews.ready}
          reviewsError={reviews.error}
          workspaces={workspaces}
          onOpenThread={onOpenThread}
          onCreatedThread={onCreatedThread}
          onRefresh={onRefresh}
        />
      ) : hasBoardContent ? (
        <>
          <div className="board-body board-kanban-wrap">
            <div className="board-kanban">
              {BOARD_COLUMN_DEFS.map((col) => {
                const cards = byColumn[col.id as keyof typeof byColumn] ?? [];
                const total = cards.length;
                const page = visiblePage(cards, shownFor(col.id));
                return (
                  <section
                    key={col.id}
                    className={`board-column${col.id === 'done' ? ' is-done' : ''}${total === 0 ? ' is-empty' : ''}`}
                  >
                    <header className="board-column-header">
                      <h3>{col.title}</h3>
                      <span className="thread-meta">{countLabel(page.visible.length, total)}</span>
                      {col.id === 'done' && total > 0 ? (
                        <button
                          type="button"
                          className="board-column-action"
                          title="Archive every merged workspace — chats move to Settings → History"
                          onClick={() => setArchiveMergedOpen(true)}
                        >
                          Archive all
                        </button>
                      ) : null}
                    </header>
                    <div className="board-column-cards">
                      {page.visible.map((group) => {
                        const primary = group[0]!;
                        return (
                          <WorktreeCard
                            key={normalizeWorktreePath(primary.worktreePath)}
                            group={group}
                            githubLogin={githubLogin}
                            reviewLabel={reviewLabelForRepo(
                              projectReviewLabels,
                              primary.repoPath,
                            )}
                            workspaces={workspaces}
                            selectedId={selectedId}
                            archiving={group.some((t) => archivingIds.has(t.id))}
                            canArchive={col.id === 'done'}
                            onOpenThread={onOpenThread}
                            onRefresh={onRefresh}
                            onArchive={() => requestArchive(group)}
                          />
                        );
                      })}
                      {page.hidden > 0 && (
                        <button
                          type="button"
                          className="board-column-more"
                          onClick={() => showMore(col.id)}
                        >
                          Show {Math.min(BOARD_PAGE_SIZE, page.hidden)} more ({page.hidden} hidden)
                        </button>
                      )}
                    </div>
                  </section>
                );
              })}
            </div>
          </div>
        </>
      ) : (
        <div className="board-body is-empty">
          <div className="chat-empty">
            <div className="chat-empty-mark" aria-hidden>
              <span className="chat-empty-cube" />
            </div>
            <h3>No workspaces yet</h3>
            <p>Add a ticket, PR, or branch to create a workspace.</p>
            <div className="chat-empty-action">
              <button type="button" className="primary" onClick={onAddToBoard}>
                Add to Board
              </button>
            </div>
          </div>
        </div>
      )}
      {archiveMergedOpen ? (
        <ConfirmDialog
          title={`Archive ${byColumn.done.length} merged workspace${byColumn.done.length === 1 ? '' : 's'}?`}
          message="Their worktrees are removed and the chats move to Settings → History."
          confirmLabel="Archive all"
          onConfirm={() => void archiveAllMerged()}
          onCancel={() => setArchiveMergedOpen(false)}
        />
      ) : null}
    </section>
  );
}
