import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Thread } from '@sideboard-ai/core';
import { chatPreviewModel } from '../lib/chat-preview-model';
import { ChatPeekContext, NoChatPreview } from '../lib/chat-preview-context';
import { useLiveThread } from '../lib/live-paint-context';
import { ActivityMark } from './ActivityMark';
import { AgentMessage } from './AgentMessage';
import { ThreadStatusIcon } from './ThreadStatusIcon';
import { UserMessageText } from './user-message-text';

/** Still "at the bottom" — new output keeps the peek pinned. */
const PIN_PX = 80;

function isEditable(el: Element | null): boolean {
  if (!el) return false;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return true;
  return el instanceof HTMLElement && el.isContentEditable;
}

function PeekTranscript({ thread, liveParts }: { thread: Thread; liveParts: Thread['messages'][number]['parts'] }) {
  const streaming = (thread.status === 'running' || thread.status === 'queued') && (liveParts?.length ?? 0) > 0;
  const openChat = useContext(ChatPeekContext).open;
  return (
    <>
      {thread.messages.map((m, i) =>
        m.role === 'agent' ? (
          <div key={`${m.ts}-${i}`} className="msg agent">
            <AgentMessage
              text={m.text}
              parts={m.parts}
              ts={m.ts}
              durationMs={m.durationMs}
              usage={m.usage}
              agent={thread.agent}
              model={thread.model}
              threadId={thread.id}
              worktreePath={thread.worktreePath}
              artifactIdPrefix={`peek-${i}`}
              onOpenThread={openChat}
            />
          </div>
        ) : m.role === 'user' && m.text ? (
          <div key={`${m.ts}-${i}`} className="msg user">
            <div className="msg-user-body">
              <UserMessageText
                text={m.text}
                threadId={thread.id}
                worktreePath={thread.worktreePath}
                onThreadLinkClick={openChat}
              />
            </div>
          </div>
        ) : null,
      )}
      {streaming ? (
        <div className="msg agent">
          <AgentMessage
            text=""
            parts={liveParts}
            agent={thread.agent}
            model={thread.model}
            threadId={thread.id}
            worktreePath={thread.worktreePath}
            artifactIdPrefix="peek-live"
            streaming
          />
        </div>
      ) : null}
    </>
  );
}

/**
 * Read-only view of another chat beside the current one. The current chat
 * stays mounted; Open navigates, Esc or × closes. Loads the transcript once
 * on open (and when the chat moves) — the hover card never does.
 */
export function ChatPeekPane({
  thread,
  variant,
  width,
  onOpen,
  onClose,
}: {
  thread: Thread;
  variant: 'slot' | 'overlay';
  width?: number;
  onOpen: () => void;
  onClose: () => void;
}) {
  const [full, setFull] = useState<Thread | null>(null);
  const live = useLiveThread(thread.id);
  const rootRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const model = chatPreviewModel(thread, { liveParts: live.parts });

  useEffect(() => {
    pinnedRef.current = true;
    setFull(null);
  }, [thread.id]);

  useEffect(() => {
    let alive = true;
    void window.sideboard
      .getThread(thread.id)
      .then((t) => {
        if (alive && t) setFull(t);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [thread.id, thread.updatedAt]);

  // Start at the bottom; follow new output only while still pinned there.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [full, live.parts]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const active = document.activeElement;
      // One Esc closes one thing. Focus in an editor outside Peek (the
      // composer, an open chat search) owns this Esc; otherwise Peek is the
      // top layer, and preventDefault tells ThreadPanel's window-level find
      // handler (it runs after this document listener) to leave search open.
      if (isEditable(active) && !rootRef.current?.contains(active)) return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const meta = [model.agentLabel, model.branch, model.pr ? `#${model.pr.number} ${model.pr.label}` : null, model.lastActivityLabel]
    .filter(Boolean)
    .join(' · ');

  return (
    <aside
      ref={rootRef}
      className={`chat-peek is-${variant}`}
      style={width ? { width } : undefined}
      aria-label={`Peek: ${model.title}`}
    >
      <header className="chat-peek-head">
        <ThreadStatusIcon status={model.status} blockedReason={model.blockedReason} />
        <div className="chat-peek-titles">
          <span className="chat-peek-title" title={model.title}>
            {model.title}
          </span>
          <span className="chat-peek-meta">{meta}</span>
        </div>
        <span className="chat-peek-badge">Read-only</span>
        <button type="button" className="chat-preview-btn" onClick={onOpen}>
          Open
        </button>
        <button type="button" className="icon-btn chat-peek-close" aria-label="Close peek" title="Close (Esc)" onClick={onClose}>
          ×
        </button>
      </header>
      {model.blockedReason ? <p className="chat-preview-blocked chat-peek-note">{model.blockedReason}</p> : null}
      {model.progress ? (
        <div className="chat-preview-progress chat-peek-note">
          <ActivityMark tone={model.status === 'queued' ? 'queued' : 'active'} size="sm" />
          <span>{model.progress}</span>
        </div>
      ) : null}
      <div
        ref={scrollRef}
        className="chat chat-peek-scroll"
        onScroll={(e) => {
          const el = e.currentTarget;
          pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < PIN_PX;
        }}
      >
        {full ? (
          <NoChatPreview>
            <PeekTranscript thread={full} liveParts={live.parts} />
          </NoChatPreview>
        ) : (
          <p className="chat-preview-empty chat-peek-note">Loading…</p>
        )}
      </div>
    </aside>
  );
}

/**
 * Peek in the current chat's side column (where artifacts open). Returns
 * null when nothing is peeked, so the caller renders its own column instead.
 */
export function useChatPeekSlot(currentId: string, width: number): ReactNode | null {
  const peek = useContext(ChatPeekContext);
  const { registerSlot, close, peekId } = peek;
  useEffect(() => registerSlot(), [registerSlot]);
  useEffect(() => {
    if (peekId === currentId) close();
  }, [peekId, currentId, close]);
  const thread = peekId && peekId !== currentId ? peek.threadFor(peekId) : null;
  if (!thread) return null;
  return (
    <ChatPeekPane
      thread={thread}
      variant="slot"
      width={width}
      onOpen={() => peek.open(thread.id)}
      onClose={close}
    />
  );
}
