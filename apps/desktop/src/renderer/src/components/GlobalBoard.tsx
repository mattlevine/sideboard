import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { OrchestratorRuntime, Thread, Workspace } from '@sideboard-ai/core';
import {
  normalizeWorktreePath, workspaceTagsFromGroup,
  worktreeDisplayLabelForGroup,
} from '@sideboard/worktree-labels';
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
  sidebarQuestionThreadId,
  worktreeAgentBlock,
  worktreeBoardStatus,
  worktreeMatchesOwnership,
  reviewLabelForRepo,
  type BoardColumnId,
  type BoardOwnershipFilter,
  type NeedsYouReviewPr,
  type NeedsYouReviewSnapshot,
  type WorktreeSortMode,
} from '../lib/home-board';
import { WorktreeSortSelect } from './WorktreeSortSelect';
import {
  isWorktreeUnread,
  latestAgentResponseAt,
  unreadWorktreeKey,
} from '../lib/unread-worktrees';
import { orderWorktreeChatsForKey, pickWorktreeChat } from '../lib/worktree-tabs';
import { useWorktreeDirtyStat } from '../lib/worktree-diff-stat';
import { FleetActivityBar } from './FleetActivityBar';
import { ThreadStatusIcon } from './ThreadStatusIcon';
import { IssueBlockedLine, WorktreePrBadges } from './WorktreePrBadges';
import { ChatCard } from './BoardChatCard';
import { NeedsYouList } from './NeedsYouList';
import { WorkspaceTags } from './WorkspaceTags';

interface Props {
  threads: Thread[];
  workspaces?: Workspace[];
  runtime: OrchestratorRuntime | null;
  /** Last-opened chat — wrapper click reopens that tab when it belongs to the card. */
  selectedId?: string | null;
  onOpenThread: (id: string) => void;
  /** Workspace created from a review row — same focus path as Create. */
  onCreatedThread: (thread: Thread) => void;
  onAddToBoard: () => void;
  onNewOrchestration: () => void;
  onRefresh: () => void;
  onArchive: (ids: string[], meta?: { title?: string; removesWorktree?: boolean }) => void | Promise<void>;
  archivingIds?: Set<string>;
  worktreeSort?: WorktreeSortMode;
  onWorktreeSortChange?: (mode: WorktreeSortMode) => void;
  ownership?: BoardOwnershipFilter;
  githubLogin?: string | null;
  projectReviewLabels?: Record<string, string>;
  leftSidebarToggle?: ReactNode;
}

function relativeTime(iso: string, now = Date.now()): string {
  const ms = now - new Date(iso).getTime();
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}


function workspaceName(path: string, workspaces: Workspace[]): string {
  return workspaces.find((w) => w.path === path)?.name
    || path.split('/').filter(Boolean).pop()
    || path;
}

export function GlobalBoard({
  threads,
  workspaces = [],
  runtime,
  selectedId = null,
  onOpenThread,
  onCreatedThread,
  onAddToBoard,
  onNewOrchestration,
  onRefresh,
  onArchive,
  archivingIds = new Set(),
  worktreeSort = DEFAULT_WORKTREE_SORT,
  onWorktreeSortChange,
  ownership = 'all',
  githubLogin = null,
  projectReviewLabels = {},
  leftSidebarToggle,
}: Props) {
  const [shownByCol, setShownByCol] = useState<Partial<Record<BoardColumnId, number>>>({});
  const [needsYouOpen, setNeedsYouOpen] = useState(false);
  const [reviews, setReviews] = useState<NeedsYouReviewSnapshot>({ prs: [], ready: false });

  const reviewRequest = useRef(0);
  const pullReviews = useCallback((refresh: boolean) => {
    const request = reviewRequest.current + 1;
    reviewRequest.current = request;
    void window.sideboard
      .needsYouReviewPrs(refresh ? { refresh: true } : undefined)
      .then((snap) => {
        if (reviewRequest.current !== request) return;
        setReviews({
          prs: snap.prs ?? [],
          ready: snap.ready === true,
          ...(snap.error ? { error: snap.error } : {}),
        });
      })
      .catch((err: unknown) => {
        if (reviewRequest.current !== request) return;
        const message = err instanceof Error
          ? err.message
          : "Couldn't load pull requests waiting on your review.";
        setReviews((prev) => ({
          prs: prev.prs,
          ready: true,
          error: message,
        }));
      });
  }, []);

  useEffect(() => {
    pullReviews(false);
    // The shared inbox cache is also 60s, so a plain read on this tick is still fresh and skips GitHub.
    const timer = window.setInterval(() => pullReviews(true), 60_000);
    return () => {
      window.clearInterval(timer);
      reviewRequest.current += 1;
    };
  }, [pullReviews]);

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
      const col = classifyWorktreeColumn(group);
      if (col === 'new' || col === 'draft' || col === 'review' || col === 'approved' || col === 'done') {
        map[col].push(group);
      }
    }
    return map;
  }, [worktrees]);

  const needsYouRows = useMemo(() => listNeedsYouChats(threads), [threads]);
  const reviewRows = useMemo(
    () =>
      reviews.prs.map((pr): NeedsYouReviewPr => ({
        ...pr,
        chatId: needsYouReviewChatId(pr, threads),
      })),
    [reviews.prs, threads],
  );
  const needsYouCount = needsYouRows.length + reviewRows.length;

  const worktreeCount = worktrees.length;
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

  function requestArchive(group: Thread[]) {
    const primary = group[0];
    if (!primary) return;
    void Promise.resolve(
      onArchive(group.map((t) => t.id), {
        title: worktreeDisplayLabelForGroup(group),
        removesWorktree: !primary.cowboy,
      }),
    ).catch((err: unknown) => {
      window.alert(err instanceof Error ? err.message : String(err));
    });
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
        <div className="worktree-ownership-tabs board-view-tabs" role="tablist" aria-label="Home">
          <button
            type="button"
            role="tab"
            aria-selected={!needsYouOpen}
            className={needsYouOpen ? undefined : 'active'}
            onClick={() => setNeedsYouOpen(false)}
          >
            Board
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={needsYouOpen}
            className={needsYouOpen ? 'active' : undefined}
            onClick={() => setNeedsYouOpen(true)}
          >
            Needs you
            {needsYouCount > 0 ? (
              <span className="needs-you-tab-count">{needsYouCount}</span>
            ) : null}
          </button>
        </div>
        <span className="thread-meta">
          {needsYouOpen
            ? needsYouCount === 0
              ? reviews.ready
                ? 'Nothing waiting'
                : 'Checking reviews…'
              : `${needsYouCount} waiting`
            : runtime
              ? `${runtime.running}/${runtime.maxConcurrent} running · ${worktreeCount} workspace${worktreeCount === 1 ? '' : 's'}`
              : '…'}
        </span>
        <div className="actions">
          {!needsYouOpen && onWorktreeSortChange ? (
            <WorktreeSortSelect
              value={worktreeSort}
              onChange={onWorktreeSortChange}
              className="worktree-sort board-sort"
            />
          ) : null}
          <button
            type="button"
            onClick={() => {
              onRefresh();
              pullReviews(true);
            }}
          >
            Refresh
          </button>
          <button
            type="button"
            onClick={onNewOrchestration}
            title="Start a new orchestration agent"
          >
            New orchestration
          </button>
          <button
            type="button"
            onClick={onAddToBoard}
            title="Create a workspace from a ticket, PR, or branch"
          >
            Add to Board
          </button>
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
          <FleetActivityBar runtime={runtime} compact />
          <div className="board-body board-kanban-wrap">
            <div className="board-kanban">
              {BOARD_COLUMN_DEFS.map((col) => {
                const cards = byColumn[col.id as keyof typeof byColumn] ?? [];
                const total = cards.length;
                const page = visiblePage(cards, shownFor(col.id));
                return (
                  <section
                    key={col.id}
                    className={`board-column${col.id === 'done' ? ' is-done' : ''}`}
                  >
                    <header className="board-column-header">
                      <h3>{col.title}</h3>
                      <span className="thread-meta">{countLabel(page.visible.length, total)}</span>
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
                      {total === 0 && (
                        <div className="board-column-empty">
                          None
                        </div>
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
    </section>
  );
}


function worktreeSourceLabel(t: Thread): string | null {
  if (t.sourceType === 'ticket' || t.sourceType === 'pr') return `${t.sourceType}:${t.sourceRef}`;
  if (t.sourceType === 'adopt' || t.cowboy) return t.sourceType === 'adopt' ? 'adopt' : 'cowboy';
  return t.sourceType === 'branch' && t.branchName ? t.branchName : null;
}

function WorktreeCard({
  group,
  workspaces,
  selectedId,
  archiving,
  canArchive,
  githubLogin,
  reviewLabel,
  onOpenThread,
  onRefresh,
  onArchive,
}: {
  group: Thread[];
  workspaces: Workspace[];
  selectedId: string | null;
  archiving: boolean;
  canArchive: boolean;
  githubLogin: string | null;
  reviewLabel?: string | null;
  onOpenThread: (id: string) => void;
  onRefresh: () => void;
  onArchive: () => void;
}) {
  const oldest = group[0]!;
  const newest = [...group].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]!;
  const primary = pickWorktreeChat(group, selectedId) ?? oldest;
  const chats = orderWorktreeChatsForKey(group, unreadWorktreeKey(oldest));
  const status = worktreeBoardStatus(group);
  const block = worktreeAgentBlock(group);
  const repo = workspaceName(oldest.repoPath, workspaces);
  const label = worktreeDisplayLabelForGroup(group);
  const unread = isWorktreeUnread(
    unreadWorktreeKey(primary),
    latestAgentResponseAt(group),
    { active: false },
  );
  const { stat, loaded } = useWorktreeDirtyStat(
    primary.id,
    primary.worktreePath,
    primary.status,
    primary.repoPath,
  );

  const dirty = loaded && Boolean(stat?.dirty);

  function openWorktree() {
    if (!archiving) onOpenThread(sidebarQuestionThreadId(group, primary.id));
  }

  return (
    <article
      className={`board-card board-card-worktree${archiving ? ' is-archiving' : ''}${block ? ' is-blocked' : ''}`}
      aria-busy={archiving}
      onClick={openWorktree}
    >
      <div className="board-card-top">
        {archiving ? (
          <span className="thread-archive-spinner" aria-hidden />
        ) : (
          <ThreadStatusIcon
            status={status}
            dirty={dirty}
            dirtyLoaded={loaded}
            additions={stat?.additions ?? 0}
            deletions={stat?.deletions ?? 0}
            unread={unread} blockedReason={block?.reason}
          />
        )}
        <div
          className="board-open"
          role="button"
          tabIndex={archiving ? -1 : 0}
          aria-label={`Open ${label}`}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              openWorktree();
            }
          }}
        >
          <div className="thread-title">
            <span className="thread-title-text">{label}</span>
            <WorktreePrBadges
              group={group}
              viewerLogin={githubLogin}
              reviewLabel={reviewLabel}
            />
          </div>
          <IssueBlockedLine group={group} />
          <div className="thread-meta">
            {archiving
              ? 'Archiving…'
              : [
                  group.length > 1 ? `${group.length} chats` : '1 chat',
                  worktreeSourceLabel(newest),
                  repo || null,
                  relativeTime(newest.updatedAt),
                ]
                  .filter(Boolean)
                  .join(' · ')}
          </div>
          {block ? <div className="thread-blocked-reason" title={block.reason}>{block.reason}</div> : null}
          <WorkspaceTags tags={workspaceTagsFromGroup(group)} board />
        </div>
      </div>
      {canArchive && (
        <div className="board-archive-row" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="board-archive-worktree"
            disabled={archiving}
            title="Archive this workspace — all chats move to Settings → History"
            onClick={(e) => {
              e.stopPropagation();
              onArchive();
            }}
          >
            {archiving ? 'Archiving…' : 'Archive workspace'}
          </button>
        </div>
      )}
      <div className={`board-card-chats${group.length > 3 ? ' is-scrollable' : ''}`}>
        {chats.map((chat) => (
          <ChatCard
            key={chat.id}
            thread={chat}
            archiving={archiving}
            onOpenThread={onOpenThread}
            onRefresh={onRefresh}
          />
        ))}
      </div>
    </article>
  );
}

