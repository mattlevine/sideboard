import { useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import {
  issueBlockedByIds,
  latestVisibleMessageText,
  type ChatAttention,
  type WorktreeListBadge,
} from '@sideboard/home-board';
import type { Thread } from '@sideboard-ai/core';
import { hidesLastErrorPreview } from '../lib/pane-progress';
import { useChatPreview } from '../lib/chat-preview-context';
import { ChatHoverTranscript } from './ChatPreview';
import { orderWorktreeChats, orderWorktreeChatsForKey } from '../lib/worktree-tabs';
import { useNestedHoverLeave } from '../lib/use-hover-intent';
import { relativeAge } from '../lib/chat-preview-model';
import { ThreadStatusIcon } from './ThreadStatusIcon';
import { WorktreeCardPrButton, WorktreeCardTop } from './WorktreeCardParts';

/** Same as the chat hover delay: the transcript loads once the pointer settles on the row. */
const WORKTREE_CARD_TRANSCRIPT_DELAY_MS = 300;
/** A card with a chat grows to at most this: `--chat-hover-card-height` (chat-preview.css). Placement before the card measures. */
const WORKTREE_CHAT_CARD_HEIGHT = 380;

function chatCardHeight(): number {
  return Math.min(WORKTREE_CHAT_CARD_HEIGHT, window.innerHeight - 24);
}

function previewSnippet(thread: Thread): string {
  if (
    thread.lastError?.trim() &&
    thread.status !== 'running' &&
    thread.status !== 'queued' &&
    !hidesLastErrorPreview(thread.lastError, thread.messages.length)
  ) {
    return thread.lastError.trim();
  }
  const last = latestVisibleMessageText(thread.messages);
  if (last) {
    const t = last.replace(/\s+/g, ' ');
    return t.length > 120 ? `${t.slice(0, 117)}…` : t;
  }
  if (thread.branchName?.trim()) return thread.branchName;
  return '';
}

export function WorktreeEditCard({
  open,
  anchorRef,
  thread,
  group,
  label,
  dirty,
  loaded,
  additions,
  deletions,
  onOpen,
  onKeepOpen,
  onOpenPr,
  chatOrderKey,
  state,
  prBadge = null,
}: {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  thread: Thread;
  group: Thread[];
  label: string;
  dirty: boolean;
  loaded: boolean;
  additions: number;
  deletions: number;
  onOpen: () => void;
  onKeepOpen: (v: boolean) => void;
  onOpenPr?: () => void;
  /** Same key as the nested chat list, so the card shows the chat listed first. */
  chatOrderKey?: string;
  /** The sidebar row's attention state, so the title's glyph matches the row's. */
  state: ChatAttention;
  /** The sidebar row's path-to-merge badge (`classifyWorktreeListBadges`); the card shows the same one. */
  prBadge?: WorktreeListBadge | null;
}) {
  // Tool details from the transcript open in their own card: reaching it does not leave this one.
  const nested = useNestedHoverLeave(() => onKeepOpen(false), () => anchorRef.current);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const placeRef = useRef<(() => void) | null>(null);
  const preview = previewSnippet(thread);
  const blockedBy = issueBlockedByIds(group);
  // The first agent chat in the nested list's order, shown as the chat hover card shows it
  // (each nested chat row gets that card for its own chat).
  const liveChats = group.filter((t) => t.status !== 'archived');
  const chatThread = open
    ? (chatOrderKey ? orderWorktreeChatsForKey(liveChats, chatOrderKey) : orderWorktreeChats(liveChats, undefined))[0] ?? null
    : null;
  const hasChat = chatThread != null;
  // The workspace's last activity: the newest of its live chats (not just the primary's).
  const activityAt = liveChats.reduce((max, t) => (t.updatedAt > max ? t.updatedAt : max), thread.updatedAt);
  const chatPreview = useChatPreview();

  useEffect(() => {
    if (!open || !anchorRef.current) {
      setPos(null);
      return;
    }
    const place = () => {
      const el = anchorRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const width = hasChat ? 420 : 320;
      const height = cardRef.current?.offsetHeight || (hasChat ? chatCardHeight() : 200);
      let left = rect.right + 10;
      if (left + width > window.innerWidth - 12) {
        left = Math.max(12, rect.left - width - 10);
      }
      let top = rect.top - 8;
      if (top + height > window.innerHeight - 12) {
        top = Math.max(12, window.innerHeight - height - 12);
      }
      setPos({ top, left });
    };
    placeRef.current = place;
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      placeRef.current = null;
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, anchorRef, thread.id, hasChat]);

  // The card sizes to its chat, which loads after the hover delay: re-place as it grows.
  const placed = pos != null;
  useEffect(() => {
    const card = cardRef.current;
    if (!placed || !card || typeof ResizeObserver === 'undefined') return;
    const grow = new ResizeObserver(() => placeRef.current?.());
    grow.observe(card);
    return () => grow.disconnect();
  }, [placed]);

  if (!open || !pos) return null;

  const openPr = () => {
    onKeepOpen(false);
    if (onOpenPr) onOpenPr();
    else onOpen();
  };

  return createPortal(
    <div
      ref={cardRef}
      className={`worktree-hover-card${hasChat ? ' has-chat' : ''}`}
      style={{ top: pos.top, left: pos.left }}
      role="dialog"
      aria-label={`Open ${label}`}
      onMouseEnter={() => {
        nested.cancel();
        onKeepOpen(true);
      }}
      onMouseLeave={nested.onMouseLeave}
      onClick={(e) => e.stopPropagation()}
    >
      {/* Same header as the chat hover card: status, title, age; then agent · workspace, git, PR. */}
      <div className="chat-preview-head">
        <ThreadStatusIcon state={state} />
        <button type="button" className="chat-preview-title is-button" title={label} onClick={onOpen}>
          {label}
        </button>
        <time
          className="chat-preview-age"
          dateTime={activityAt}
          title={`Last activity ${new Date(activityAt).toLocaleString()}`}
        >
          {relativeAge(activityAt, Date.now())}
        </time>
      </div>
      <WorktreeCardTop
        thread={thread}
        dirty={dirty}
        loaded={loaded}
        additions={additions}
        deletions={deletions}
        showStatus={false}
        agent={chatThread ?? thread}
        prUrl={(group.find((t) => t.prUrl) ?? thread).prUrl}
        pr={
          <WorktreeCardPrButton
            thread={thread}
            open={open}
            compact
            badge={prBadge}
            onOpenPr={openPr}
            onPrRequested={() => onKeepOpen(false)}
          />
        }
      />
      {blockedBy.length > 0 ? (
        <p className="worktree-hover-card-blocked">
          Blocked by {blockedBy.join(', ')}
        </p>
      ) : null}
      {chatThread ? (
        <ChatHoverTranscript
          thread={chatThread}
          className="is-inset"
          // This card opens at once; passing over rows must not read every transcript.
          loadDelayMs={WORKTREE_CARD_TRANSCRIPT_DELAY_MS}
          onOpenThread={(ref) => {
            if (ref === thread.id) {
              onOpen();
              return;
            }
            onKeepOpen(false);
            chatPreview.open?.(ref);
          }}
        />
      ) : preview ? (
        <p className="worktree-hover-card-preview">{preview}</p>
      ) : null}
    </div>,
    document.body,
  );
}
