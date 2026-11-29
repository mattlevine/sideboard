import { useMemo, useState, type ReactNode } from 'react';
import type { MessagePart, OrchestratorRuntime, Thread, Workspace } from '@sideboard-ai/core';
import {
  formatPlanQuestionAnswers,
  type PlanQuestion,
  type PlanQuestionAnswer,
} from '@sideboard/plan-ask-user';
import { hidesLastErrorPreview } from '../lib/pane-progress';
import {
  normalizeWorktreePath, workspaceTagsFromGroup,
  worktreeDisplayLabelForGroup,
} from '@sideboard/worktree-labels';
import { CLOUD_ORCHESTRATOR_GOAL, threadDisplayTitle } from '../lib/global-workspace';
import {
  BOARD_COLUMN_DEFS,
  BOARD_PAGE_SIZE,
  classifyWorktreeColumn,
  compactPreview,
  markdownPreviewSource,
  DEFAULT_WORKTREE_SORT,
  latestVisibleMessageText,
  groupHomeBoardWorktrees,
  isHomeBoardThread,
  listNeedsYouChats,
  visiblePage,
  sidebarQuestionThreadId,
  visibleAgentBlock, worktreeAgentBlock, worktreeBoardStatus,
  worktreeMatchesOwnership,
  reviewLabelForRepo,
  type BoardColumnId,
  type BoardOwnershipFilter,
  type NeedsYouChat,
  type WorktreeSortMode,
} from '../lib/home-board';
import { approveNeedsYouPlan, sendNeedsYouMessage } from '../lib/composer-send';
import { WorktreeOwnershipFilter } from './WorktreeOwnershipFilter';
import { WorktreeSortSelect } from './WorktreeSortSelect';
import {
  isWorktreeUnread,
  latestAgentResponseAt,
  unreadWorktreeKey,
} from '../lib/unread-worktrees';
import { orderWorktreeChatsForKey, pickWorktreeChat } from '../lib/worktree-tabs';
import { useLiveThread } from '../lib/live-paint-context';
import { useWorktreeDirtyStat } from '../lib/worktree-diff-stat';
import { FleetActivityBar } from './FleetActivityBar';
import { MarkdownMessage } from './MarkdownMessage';
import { ThreadStatusIcon } from './ThreadStatusIcon';
import { IssueBlockedLine, WorktreePrBadges } from './WorktreePrBadges';
import { ToolPermissionBar } from './ToolPermissionBar';
import { WorkspaceTags } from './WorkspaceTags';

interface Props {
  threads: Thread[];
  workspaces?: Workspace[];
  runtime: OrchestratorRuntime | null;
  /** Last-opened chat — wrapper click reopens that tab when it belongs to the card. */
  selectedId?: string | null;
  onOpenThread: (id: string) => void;
  onAddToBoard: () => void;
  onNewOrchestration: () => void;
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

function previewForThread(
  t: Thread,
  liveParts: MessagePart[] | undefined,
): { text: string; markdown: boolean } {
  if (
    t.lastError &&
    t.status !== 'running' &&
    t.status !== 'queued' &&
    !hidesLastErrorPreview(t.lastError, t.messages.length)
  ) {
    return { text: t.lastError, markdown: false };
  }
  const text = latestVisibleMessageText(t.messages, liveParts);
  if (text) return { text, markdown: true };
  if (t.sourceRef?.trim() && t.sourceRef !== CLOUD_ORCHESTRATOR_GOAL) {
    return { text: t.sourceRef, markdown: false };
  }
  return { text: '', markdown: false };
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
  onAddToBoard,
  onNewOrchestration,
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
}: Props) {
  const [shownByCol, setShownByCol] = useState<Partial<Record<BoardColumnId, number>>>({});
  const [needsYouOpen, setNeedsYouOpen] = useState(false);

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
            {needsYouRows.length > 0 ? (
              <span className="needs-you-tab-count">{needsYouRows.length}</span>
            ) : null}
          </button>
        </div>
        <span className="thread-meta">
          {needsYouOpen
            ? needsYouRows.length === 0
              ? 'Nothing waiting'
              : `${needsYouRows.length} waiting`
            : runtime
              ? `${runtime.running}/${runtime.maxConcurrent} running · ${worktreeCount} workspace${worktreeCount === 1 ? '' : 's'}`
              : '…'}
        </span>
        <div className="actions">
          {!needsYouOpen && onOwnershipChange ? (
            <WorktreeOwnershipFilter
              value={ownership}
              onChange={onOwnershipChange}
              githubLogin={githubLogin}
              className="worktree-ownership board-ownership"
            />
          ) : null}
          {!needsYouOpen && onWorktreeSortChange ? (
            <WorktreeSortSelect
              value={worktreeSort}
              onChange={onWorktreeSortChange}
              className="worktree-sort board-sort"
            />
          ) : null}
          <button type="button" onClick={onRefresh}>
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
          workspaces={workspaces}
          onOpenThread={onOpenThread}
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

function needsYouKindLabel(source: NeedsYouChat<Thread>['source']): string {
  switch (source) {
    case 'permission':
      return 'Permission';
    case 'reported':
      return 'Blocked';
    case 'plan':
      return 'Plan';
    case 'ask_user':
      return 'Question';
    case 'decision':
      return 'Decision';
  }
}

function reasonWorthShowing(title: string, reason: string): boolean {
  const text = reason.trim();
  const name = title.trim();
  if (!text) return false;
  if (text === name) return false;
  if (name && text === `Asked the user: ${name}`) return false;
  return true;
}

function questionHeading(reason: string, question: string, count: number): string {
  const text = question.trim();
  if (!text) return '';
  if (count === 1 && reason.includes(text)) return '';
  return text;
}

function NeedsYouList({
  rows,
  workspaces,
  onOpenThread,
  onRefresh,
}: {
  rows: NeedsYouChat<Thread>[];
  workspaces: Workspace[];
  onOpenThread: (id: string) => void;
  onRefresh: () => void;
}) {
  if (rows.length === 0) {
    return (
      <div className="board-body is-empty">
        <div className="chat-empty">
          <h3>Nothing needs you</h3>
          <p>Questions, plans, and permissions show up here. Answer them without opening the chat.</p>
        </div>
      </div>
    );
  }
  return (
    <div className="board-body needs-you">
      <div className="needs-you-list">
        {rows.map((row) => (
          <NeedsYouRow
            key={row.thread.id}
            row={row}
            workspaces={workspaces}
            onOpenThread={onOpenThread}
            onRefresh={onRefresh}
          />
        ))}
      </div>
    </div>
  );
}

function NeedsYouRow({
  row,
  workspaces,
  onOpenThread,
  onRefresh,
}: {
  row: NeedsYouChat<Thread>;
  workspaces: Workspace[];
  onOpenThread: (id: string) => void;
  onRefresh: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const title = threadDisplayTitle(row.thread);
  const repo = workspaceName(row.thread.repoPath, workspaces);
  const branch = row.thread.branchName?.trim() || '';
  const meta = [repo || null, branch && branch !== title && branch !== repo ? branch : null]
    .filter(Boolean)
    .join(' · ');
  const open = () => onOpenThread(row.thread.id);
  const showReason = reasonWorthShowing(title, row.reason);

  async function send(text: string) {
    if (busy || sent) return;
    setBusy(true);
    setError('');
    try {
      await sendNeedsYouMessage(row.thread.id, text);
      setSent(true);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  async function approve() {
    if (busy || sent) return;
    setBusy(true);
    setError('');
    try {
      await approveNeedsYouPlan(row.thread.id);
      setSent(true);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  const answer = row.answer;
  const permissionDetail =
    answer?.kind === 'permission' && answer.permission.detail && answer.permission.detail !== row.reason
      ? answer.permission.detail
      : '';
  const permissionPath =
    answer?.kind === 'permission' && answer.permission.path && !row.reason.includes(answer.permission.path)
      ? answer.permission.path
      : '';

  return (
    <article className="board-card needs-you-card is-blocked">
      <div className="needs-you-kicker">
        <span className="needs-you-kind">{needsYouKindLabel(row.source)}</span>
        <span className="needs-you-sep" aria-hidden>·</span>
        <span>{relativeTime(row.at)}</span>
        <button type="button" className="needs-you-open" onClick={open}>
          Open
        </button>
      </div>
      <button type="button" className="board-open needs-you-title" onClick={open}>
        {title}
      </button>
      {meta ? <div className="needs-you-meta">{meta}</div> : null}
      {showReason ? <p className="needs-you-reason">{row.reason}</p> : null}
      {permissionDetail ? <p className="needs-you-detail">{permissionDetail}</p> : null}
      {permissionPath ? <p className="needs-you-detail">{permissionPath}</p> : null}
      {sent ? (
        <p className="needs-you-sent">Sent</p>
      ) : answer?.kind === 'permission' ? (
        <ToolPermissionBar
          prompt={answer.permission}
          compact
          onSettled={() => {
            setSent(true);
            onRefresh();
          }}
        />
      ) : answer?.kind === 'plan' ? (
        <div className="needs-you-actions">
          <button type="button" className="primary needs-you-approve" disabled={busy} onClick={() => void approve()}>
            Approve
          </button>
        </div>
      ) : answer?.kind === 'ask' ? (
        <NeedsYouAsk questions={answer.questions} reason={row.reason} busy={busy} onSend={(text) => void send(text)} />
      ) : null}
      {error ? <p className="needs-you-error">{error}</p> : null}
    </article>
  );
}

function NeedsYouAsk({
  questions,
  reason,
  busy,
  onSend,
}: {
  questions: PlanQuestion[];
  reason: string;
  busy: boolean;
  onSend: (text: string) => void;
}) {
  const singleTap =
    questions.length === 1 && !questions[0]?.multiSelect && (questions[0]?.options.length ?? 0) > 0;
  if (singleTap) {
    const question = questions[0]!;
    return (
      <div className="needs-you-choices">
        {question.options.map((option) => (
          <button
            key={option.label}
            type="button"
            className="needs-you-choice"
            disabled={busy}
            onClick={() => onSend(formatAskAnswer(questions, [{ questionIndex: 0, selected: [option.label] }]))}
          >
            <span className="needs-you-choice-label">{option.label}</span>
            {option.description ? <span className="needs-you-choice-desc">{option.description}</span> : null}
          </button>
        ))}
      </div>
    );
  }
  return <NeedsYouAskForm questions={questions} reason={reason} busy={busy} onSend={onSend} />;
}

function NeedsYouAskForm({
  questions,
  reason,
  busy,
  onSend,
}: {
  questions: PlanQuestion[];
  reason: string;
  busy: boolean;
  onSend: (text: string) => void;
}) {
  const [picked, setPicked] = useState<string[][]>(() => questions.map(() => []));
  const [notes, setNotes] = useState<string[]>(() => questions.map(() => ''));

  function toggle(index: number, label: string, multi: boolean) {
    setPicked((prev) => {
      const next = prev.map((row) => [...row]);
      const current = new Set(next[index] ?? []);
      if (multi) {
        if (current.has(label)) current.delete(label);
        else current.add(label);
      } else {
        current.clear();
        current.add(label);
      }
      next[index] = [...current];
      return next;
    });
  }

  const ready = questions.every((question, index) => {
    if ((picked[index]?.length ?? 0) > 0) return true;
    if (question.options.length === 0 && notes[index]?.trim()) return true;
    return false;
  });

  function submit() {
    if (!ready || busy) return;
    const answers: PlanQuestionAnswer[] = questions.map((question, index) => ({
      questionIndex: index,
      selected: picked[index] ?? [],
      other: question.options.length === 0 ? notes[index]?.trim() || undefined : undefined,
    }));
    onSend(formatAskAnswer(questions, answers));
  }

  return (
    <div className="needs-you-actions">
      {questions.map((question, index) => {
        const heading = questionHeading(reason, question.question, questions.length);
        return (
          <div key={question.question} className="needs-you-question">
            {question.header ? <div className="needs-you-question-header">{question.header}</div> : null}
            {heading ? <p className="needs-you-question-text">{heading}</p> : null}
            {question.options.length > 0 ? (
              <div className="needs-you-choices">
                {question.options.map((option) => {
                  const selected = picked[index]?.includes(option.label) ?? false;
                  return (
                    <button
                      key={option.label}
                      type="button"
                      className={`needs-you-choice${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() => toggle(index, option.label, Boolean(question.multiSelect))}
                    >
                      <span className="needs-you-choice-label">{option.label}</span>
                      {option.description ? (
                        <span className="needs-you-choice-desc">{option.description}</span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : (
              <input
                className="needs-you-note"
                value={notes[index] ?? ''}
                disabled={busy}
                placeholder="Your answer"
                aria-label={question.question || 'Your answer'}
                onChange={(e) => {
                  const value = e.target.value;
                  setNotes((prev) => {
                    const next = [...prev];
                    next[index] = value;
                    return next;
                  });
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    submit();
                  }
                }}
              />
            )}
          </div>
        );
      })}
      <button type="button" className="primary needs-you-approve" disabled={busy || !ready} onClick={submit}>
        Answer
      </button>
    </div>
  );
}

function formatAskAnswer(questions: PlanQuestion[], answers: PlanQuestionAnswer[]): string {
  return formatPlanQuestionAnswers(questions, answers);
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

function ChatCard({
  thread: t,
  archiving,
  onOpenThread,
  onRefresh,
}: {
  thread: Thread;
  archiving: boolean;
  onOpenThread: (id: string) => void;
  onRefresh: () => void;
}) {
  const live = useLiveThread(t.id);
  const streaming = t.status === 'running' || t.status === 'queued';
  const { text: previewText, markdown: previewIsMarkdown } = previewForThread(t, live.parts);
  // Streaming cards update every animation frame — skip remark-gfm so five
  // live worktrees cannot block clicks on Home.
  const preview = previewText
    ? streaming || !previewIsMarkdown
      ? compactPreview(previewText)
      : markdownPreviewSource(previewText)
    : '';
  const canStop = t.status === 'running' || t.status === 'queued';
  const block = visibleAgentBlock(t);
  return (
    <div
      className={`board-card board-card-chat${block ? ' is-blocked' : ''}`}
      role="button"
      tabIndex={0}
      onClick={(e) => {
        e.stopPropagation();
        if (!archiving) onOpenThread(t.id);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          if (!archiving) onOpenThread(t.id);
        }
      }}
    >
      <div className="board-card-top">
        <span className={`dot ${block ? 'blocked' : t.status}`} title={block?.reason ?? t.status} />
        <div className="board-open">
          <div className="thread-title">{threadDisplayTitle(t)}</div>
          <div className="thread-meta">
            {[
              t.agent,
              block ? 'blocked' : t.status,
              t.queue.length ? `q${t.queue.length}` : null,
              relativeTime(t.updatedAt),
            ]
              .filter(Boolean)
              .join(' · ')}
          </div>
          {block ? <div className="thread-blocked-reason" title={block.reason}>{block.reason}</div> : null}
        </div>
      </div>
      {preview ? (
        <div className="board-preview board-preview-compact">
          {previewIsMarkdown && !streaming ? (
            <MarkdownMessage
              text={preview}
              className="md md-compact"
              expandImages={false}
              onThreadLinkClick={onOpenThread}
            />
          ) : (
            preview
          )}
        </div>
      ) : null}
      {canStop && (
        <div className="board-row-actions">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void window.sideboard.stopThread(t.id).then(onRefresh);
            }}
          >
            Stop
          </button>
        </div>
      )}
    </div>
  );
}
