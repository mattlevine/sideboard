import type { Thread, Workspace } from '@sideboard-ai/core';
import { workspaceTagsFromGroup, worktreeDisplayLabelForGroup } from '@sideboard/worktree-labels';
import { unreadWorktreeKey } from '../lib/unread-worktrees';
import { ATTENTION_LABEL } from '@sideboard/home-board';
import { workspacePrBadge } from '../lib/pr-viewer';
import { attentionOpenChatId, attentionText, groupAttentionView } from '../lib/attention-view';
import { orderWorktreeChatsForKey, pickWorktreeChat } from '../lib/worktree-tabs';
import { useWorktreeDirtyStat } from '../lib/worktree-diff-stat';
import { ChatCard } from './BoardChatCard';
import { ThreadStatusIcon } from './ThreadStatusIcon';
import { WorkspaceTags } from './WorkspaceTags';
import { IssueBlockedLine } from './WorktreePrBadges';
import { CloudMark } from './CloudMark';

/**
 * One workspace on the Board. The first line is its state: the attention word
 * and the pull request label. Then the title, up to two lines, then chats ·
 * project · age, tags, and its chats as rows, which carry the reason (the
 * error, the question). The branch is in each chat's hover card, not on the card.
 */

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

/** Where the workspace came from, when that is not just a branch (the branch is in the hover card). */
function worktreeSourceLabel(t: Thread): string | null {
  if (t.sourceType === 'ticket' || t.sourceType === 'pr') return `${t.sourceType}:${t.sourceRef}`;
  if (t.sourceType === 'adopt' || t.cowboy) return t.sourceType === 'adopt' ? 'adopt' : 'cowboy';
  return null;
}

export function WorktreeCard({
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
  // Same attention state as the sidebar row (docs/system/attention.md).
  const state = groupAttentionView(group);
  const badge = workspacePrBadge(group, githubLogin, reviewLabel);
  const statusWord = state.cause === 'queued' ? 'Queued' : ATTENTION_LABEL[state.attention];
  const repo = workspaceName(oldest.repoPath, workspaces);
  const label = worktreeDisplayLabelForGroup(group);
  const { stat, loaded } = useWorktreeDirtyStat(
    primary.id,
    primary.worktreePath,
    primary.status,
    primary.repoPath,
  );

  const dirty = loaded && Boolean(stat?.dirty);

  function openWorktree() {
    // The chat behind the card's state (the one that failed or asks), not a healthy sibling.
    if (!archiving) onOpenThread(attentionOpenChatId(state, primary.id));
  }

  return (
    <article
      className={`board-card board-card-worktree${archiving ? ' is-archiving' : ''}${state.attention === 'needs_input' ? ' is-blocked' : state.attention === 'failed' ? ' is-failed' : ''}`}
      aria-busy={archiving}
      onClick={openWorktree}
    >
      <div className="board-card-top">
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
          <div className="board-card-status">
            <span className={`board-card-status-word is-${state.attention}`} title={attentionText(state)}>
              {statusWord}
            </span>
            <CloudMark state={state} />
            {badge ? (
              <span className={`board-badge ${badge.mod}`} title={badge.title}>
                {badge.label}
              </span>
            ) : null}
          </div>
          <div className="board-card-title" title={label}>
            {label}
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
          <WorkspaceTags tags={workspaceTagsFromGroup(group)} board />
        </div>
      </div>
      <div className={`board-card-chats${group.length > 3 ? ' is-scrollable' : ''}`}>
        {chats.map((chat) => (
          <ChatCard
            key={chat.id}
            thread={chat}
            archiving={archiving}
            onOpenThread={onOpenThread}
            onRefresh={onRefresh}
            solo={group.length === 1}
            prLabelId={badge?.id ?? null}
            workspaceTitle={label}
          />
        ))}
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
            {archiving ? 'Archiving…' : 'Archive'}
          </button>
        </div>
      )}
    </article>
  );
}
