import type { MessagePart, Thread } from '@sideboard-ai/core';
import { hidesLastErrorPreview } from '../lib/pane-progress';
import { CLOUD_ORCHESTRATOR_GOAL, threadDisplayTitle } from '../lib/global-workspace';
import {
  compactPreview,
  latestVisibleMessageText,
  markdownPreviewSource,
  ATTENTION_LABEL,
} from '../lib/home-board';
import { chatAttentionView } from '../lib/attention-view';
import { ThreadStatusIcon } from './ThreadStatusIcon';
import { useLiveThread } from '../lib/live-paint-context';
import { useChatPreview } from '../lib/chat-preview-context';
import { MarkdownMessage } from './MarkdownMessage';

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

function sameTitle(a: string, b: string | undefined): boolean {
  const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
  return b != null && norm(a) === norm(b);
}

export function ChatCard({
  thread: t,
  archiving,
  onOpenThread,
  onRefresh,
  solo = false,
  workspaceTitle,
}: {
  thread: Thread;
  archiving: boolean;
  /** Only chat in its workspace: the workspace card already shows its block. */
  solo?: boolean;
  /** The workspace card's label. A solo chat skips its own title only when it says the same thing. */
  workspaceTitle?: string;
  onOpenThread: (id: string) => void;
  onRefresh: () => void;
}) {
  const live = useLiveThread(t.id);
  // The shared chat hover card (same as the sidebar's nested chat rows).
  const chatPreview = useChatPreview();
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
  const state = chatAttentionView(t);
  const urgent = state.attention === 'needs_input' || state.attention === 'failed';
  const title = threadDisplayTitle(t);
  const repeatsTitle = solo && sameTitle(title, workspaceTitle);
  return (
    <div
      // The workspace card carries the stripe; a chat row inside it says its state with the glyph and word.
      className="board-card board-card-chat"
      role="button"
      tabIndex={0}
      {...(archiving ? {} : chatPreview.trigger(t.id, { prefer: 'right' }))}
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
        <ThreadStatusIcon state={state} />
        <div className="board-open">
          {repeatsTitle ? null : <div className="thread-title">{title}</div>}
          <div className="thread-meta">
            {[
              t.agent,
              // Idle and done are the default; only a state worth noticing earns its word.
              state.attention === 'idle' || state.attention === 'done' ? null : ATTENTION_LABEL[state.attention].toLowerCase(),
              t.queue.length ? `q${t.queue.length}` : null,
              relativeTime(t.updatedAt),
            ]
              .filter(Boolean)
              .join(' · ')}
          </div>
          {urgent && !solo && state.reason ? (
            <div className="thread-blocked-reason">{state.reason}</div>
          ) : null}
        </div>
      </div>
      {preview ? (
        <div className="board-preview board-preview-compact">
          {previewIsMarkdown && !streaming ? (
            <MarkdownMessage
              text={preview}
              className="md md-compact"
              expandImages={false}
              threadId={t.id}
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
