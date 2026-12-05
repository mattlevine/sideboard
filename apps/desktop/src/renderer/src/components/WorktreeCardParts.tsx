import { useEffect, useState, type ReactNode } from 'react';
import type { Thread } from '@sideboard-ai/core';
import type { WorktreeListBadge } from '@sideboard/home-board';
import { agentKindLabel } from '../lib/agent-kind-label';
import { AgentKindIcon } from './AgentKindIcon';
import {
  followThreadPrMeta,
  sidebarPrHasKnownStatus,
  type SidebarPrMeta,
} from '../lib/follow-thread-pr';
import { classifyMergeIssue, prPillModifier, prPillStatusLabel } from '../lib/pr-format';
import { billedUsageLabel, costCoverage, sumUsage, usageTooltip } from '../lib/tokens';
import { useShowCost } from '../lib/show-cost';
import { useWorktreeDirtyStat } from '../lib/worktree-diff-stat';

/**
 * The workspace parts of a sidebar hover card: the slug + git line on top, with
 * the PR button (`WorktreeCardPrButton`) at its right (`pr` slot). The workspace
 * hover card (`WorktreeEditCard`) and the chat hover card for a sidebar chat row
 * (`ChatPreview`) both use the top line, so they read the same. Only the chat
 * card has the spend footer (`WorktreeCardFooter`); both show the age in the head.
 */

function prNumberFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = url.match(/\/pull\/(\d+)/);
  return m?.[1] ?? null;
}

function hoverPrFromIpc(meta: {
  number: number;
  url: string;
  state: string;
  isDraft: boolean;
  title?: string;
  reviewDecision: string | null;
  isInMergeQueue?: boolean;
  mergeable?: string | null;
  mergeStateStatus?: string | null;
  baseRefName?: string;
}): SidebarPrMeta {
  return {
    number: meta.number,
    url: meta.url,
    state: meta.state,
    isDraft: meta.isDraft,
    title: meta.title ?? '',
    reviewDecision: meta.reviewDecision,
    isInMergeQueue: Boolean(meta.isInMergeQueue),
    mergeable: meta.mergeable ?? null,
    mergeStateStatus: meta.mergeStateStatus ?? null,
    baseRefName: meta.baseRefName ?? '',
  };
}

function hoverPillOpts(prMeta: SidebarPrMeta | null) {
  const prState = (prMeta?.state ?? '').toUpperCase();
  const prMerged = prState === 'MERGED';
  const prClosed = prState === 'CLOSED';
  const prIsOpen = Boolean(prMeta) && !prMerged && !prClosed;
  const prDraft = Boolean(prMeta?.isDraft) && prIsOpen;
  const inMergeQueue = prIsOpen && Boolean(prMeta?.isInMergeQueue);
  const mergeIssue = classifyMergeIssue({
    mergeable: prMeta?.mergeable,
    mergeStateStatus: prMeta?.mergeStateStatus,
    inMergeQueue,
  });
  return {
    merged: prMerged,
    closed: prClosed,
    draft: prDraft,
    reviewDecision: prIsOpen && !prDraft ? (prMeta?.reviewDecision ?? null) : null,
    inMergeQueue,
    mergeConflicts: mergeIssue === 'conflicts',
    branchBehind: mergeIssue === 'behind',
    baseRefName: prMeta?.baseRefName,
  };
}

export function worktreeSlug(thread: Thread): string {
  const base = thread.worktreePath.replace(/\/$/, '').split('/').pop();
  return base || thread.branchName.replace(/^thread\//, '') || 'workspace';
}

function groupSpendLabel(
  threads: Thread[],
  showCost: boolean,
): { label: string; tooltip: string } | null {
  const messages = threads.flatMap((t) => t.messages);
  const usage = sumUsage(messages.map((m) => m.usage));
  if (!usage) return null;
  const silentTurns = costCoverage(messages).silentTurns;
  const chatNote =
    threads.length > 1 ? ` across ${threads.length} open chats` : '';
  return {
    label: billedUsageLabel(usage, showCost, silentTurns > 0),
    tooltip: `Open chats${chatNote} — ${usageTooltip(usage, { showCost, silentTurns })}`,
  };
}

export function WorktreeCardTop({
  thread,
  dirty,
  loaded,
  additions,
  deletions,
  showStatus = true,
  pr,
  agent,
  prUrl,
}: {
  thread: Thread;
  dirty: boolean;
  loaded: boolean;
  additions: number;
  deletions: number;
  /** The ✓/● mark. Off when the card's own header already shows the chat's status. */
  showStatus?: boolean;
  /** PR button shown at the right of the git line (`WorktreeCardPrButton`). */
  pr?: ReactNode;
  /**
   * Lead the line with this chat's agent (icon + label, then `·`), like the chat hover card's
   * meta row. The line then sits under the title row.
   */
  agent?: Pick<Thread, 'agent' | 'acpHarness'>;
  /** The workspace's PR; its number follows the git count (`clean #498`). */
  prUrl?: string | null;
}) {
  const prNum = prNumberFromUrl(prUrl);
  const ok = thread.status === 'idle' || thread.status === 'stopped' || thread.status === 'archived';
  const gitLabel = !loaded ? '…' : dirty ? `+${additions} −${deletions}` : 'clean';
  const gitTitle = dirty
    ? `Uncommitted +${additions} −${deletions}`
    : loaded
      ? 'Working tree clean'
      : 'Loading git status…';
  return (
    <div className={`worktree-hover-card-top${agent ? ' has-agent' : ''}`}>
      {agent ? (
        <>
          <AgentKindIcon agent={agent.agent} acpHarness={agent.acpHarness} />
          <span className="worktree-hover-card-agent">{agentKindLabel(agent.agent, agent.acpHarness)}</span>
        </>
      ) : null}
      <span className="worktree-hover-card-slug">{worktreeSlug(thread)}</span>
      <span
        className={`worktree-hover-card-git${dirty ? ' is-dirty' : ''}${loaded ? '' : ' is-loading'}`}
        title={gitTitle}
        aria-label={gitTitle.replace(/…$/, '')}
      >
        {dirty && loaded ? (
          <>
            <span className="add">+{additions}</span>
            <span className="del">−{deletions}</span>
          </>
        ) : (
          gitLabel
        )}
      </span>
      {prNum ? (
        <span className="worktree-hover-card-pr-num" title={`Pull request #${prNum}`}>
          #{prNum}
        </span>
      ) : null}
      {pr}
      {showStatus ? (
        <span
          className={`worktree-hover-card-status${ok ? ' ok' : ''}${dirty ? ' dirty' : ''}`}
          title={thread.status}
          aria-label={thread.status}
        >
          {ok && !dirty ? '✓' : '●'}
        </span>
      ) : null}
    </div>
  );
}

/**
 * `WorktreeCardTop` that reads its own git status (a chat card has no sidebar row
 * to borrow it from; the row's last count paints at once). No status mark: the
 * chat card's header already shows the chat's status.
 */
export function WorktreeCardTopLive({
  thread,
  pr,
  agent,
  prUrl,
}: {
  thread: Thread;
  pr?: ReactNode;
  agent?: Pick<Thread, 'agent' | 'acpHarness'>;
  prUrl?: string | null;
}) {
  const { stat, loaded } = useWorktreeDirtyStat(thread.id, thread.worktreePath, thread.status, thread.repoPath);
  return (
    <WorktreeCardTop
      thread={thread}
      dirty={loaded && Boolean(stat?.dirty)}
      loaded={loaded}
      additions={stat?.additions ?? 0}
      deletions={stat?.deletions ?? 0}
      showStatus={false}
      pr={pr}
      agent={agent}
      prUrl={prUrl}
    />
  );
}

/** PR button (or Create PR) for `thread`'s branch. Reads PR meta while `open`. */
export function WorktreeCardPrButton({
  thread,
  open,
  onOpenPr,
  onPrRequested,
  compact = false,
  badge = null,
}: {
  /** The chat whose PR the button opens (and whose branch Create PR pushes). */
  thread: Thread;
  open: boolean;
  onOpenPr: () => void;
  /** Create PR sent its prompt to the chat. */
  onPrRequested: () => void;
  /** Smaller pill for the card's top row. */
  compact?: boolean;
  /**
   * The sidebar row's badge (`new`, `draft`, …). When set, the button is that same badge:
   * it opens the PR, or creates a draft PR when there is none.
   */
  badge?: WorktreeListBadge | null;
}) {
  const [prBusy, setPrBusy] = useState(false);
  const [prMeta, setPrMeta] = useState<SidebarPrMeta | null>(null);
  const prUrl = prMeta?.url ?? thread.prUrl ?? null;
  const prNum =
    prMeta?.number != null && prMeta.number > 0
      ? String(prMeta.number)
      : prNumberFromUrl(prUrl ?? thread.prUrl);

  useEffect(() => {
    setPrMeta((prev) => followThreadPrMeta(prev, thread));
  }, [
    thread.prUrl,
    thread.prState,
    thread.prIsDraft,
    thread.prTitle,
    thread.prReviewDecision,
    thread.prMergeable,
    thread.prMergeStateStatus,
    thread.prIsInMergeQueue,
  ]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void (async () => {
      try {
        const meta = await window.sideboard.getPrMeta(thread.id);
        if (cancelled) return;
        setPrMeta(meta ? hoverPrFromIpc(meta) : null);
      } catch {
        if (!cancelled) setPrMeta(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, thread.id, thread.prUrl, thread.branchName, thread.prState, thread.prIsDraft]);

  async function createPr() {
    if (prBusy) return;
    setPrBusy(true);
    try {
      await window.sideboard.sendToThread(thread.id, 'Commit, push, and open a draft PR.');
      onPrRequested();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : String(err));
    } finally {
      setPrBusy(false);
    }
  }

  const pillOpts = hoverPillOpts(prMeta);
  const prStatusLabel = sidebarPrHasKnownStatus(prMeta) ? prPillStatusLabel(pillOpts) : null;
  const prStatusMod = sidebarPrHasKnownStatus(prMeta) ? prPillModifier(pillOpts) : '';
  const base = `worktree-hover-card-btn${compact ? ' is-compact' : ''}`;

  if (badge) {
    const action = prNum ? `Open #${prNum}` : prBusy ? 'Creating a draft PR…' : 'Create a draft PR';
    return (
      <button
        type="button"
        className={`board-badge ${badge.mod}${badge.conflict ? ' has-conflict' : ''} worktree-hover-card-badge`}
        title={`${badge.title} · ${action}`}
        aria-label={`${badge.label}: ${action}`}
        disabled={prBusy}
        onClick={prNum ? onOpenPr : () => void createPr()}
      >
        {badge.label}
        {badge.conflict ? <span className="board-badge-conflict" aria-hidden /> : null}
      </button>
    );
  }

  return prNum ? (
    <button
      type="button"
      className={`${base}${prStatusMod ? ` ${prStatusMod}` : ''}`}
      title={prStatusLabel ? `Open #${prNum} · ${prStatusLabel}` : `Open #${prNum}`}
      onClick={onOpenPr}
    >
      <span aria-hidden>⎇</span>
      #{prNum}
      {prStatusLabel ? <span className="worktree-hover-card-btn-status">{prStatusLabel}</span> : null}
    </button>
  ) : (
    <button type="button" className={`${base} is-create`} disabled={prBusy} onClick={() => void createPr()}>
      <span aria-hidden>⎇</span>
      {prBusy ? 'Creating…' : 'Create PR'}
    </button>
  );
}

/** The workspace's spend at the card's bottom (chat hover card). Nothing when spend is hidden or zero. */
export function WorktreeCardFooter({ group }: { group: Thread[] }) {
  const showCost = useShowCost();
  const spend = groupSpendLabel(group, showCost);
  if (!spend) return null;
  return (
    <div className="worktree-hover-card-footer">
      <div className="worktree-hover-card-meta">
        <span className="worktree-hover-card-usage" title={spend.tooltip}>
          {spend.label}
        </span>
      </div>
    </div>
  );
}
