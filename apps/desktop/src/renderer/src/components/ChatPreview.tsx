import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ChatPreviewFields, Thread } from '@sideboard-ai/core';
import { createChatPreviewCache } from '../lib/chat-preview-cache';
import { chatPreviewModel, resolveChatRef } from '../lib/chat-preview-model';
import { createHoverIntent, type HoverIntent } from '../lib/hover-intent';
import { useLiveThread } from '../lib/live-paint-context';
import { ChatPreviewContext, NoChatPreview, type ChatPreviewApi } from '../lib/chat-preview-context';
import {
  hoverTriggerProps,
  useHoverIntentState,
  useWheelCancelsHover,
} from '../lib/use-hover-intent';
import { ActivityMark } from './ActivityMark';
import { AgentKindIcon } from './AgentKindIcon';
import { AgentMessage } from './AgentMessage';
import { HoverCard } from './HoverCard';
import { MarkdownMessage } from './MarkdownMessage';
import { ThreadStatusIcon } from './ThreadStatusIcon';
import { UserMessageText } from './user-message-text';
import '../styles/chat-preview.css';

type Prefer = 'below' | 'right';
type Payload = { id: string; anchor: HTMLElement; prefer: Prefer };

const previewCache = createChatPreviewCache((id) => window.sideboard.getChatPreview(id));

function useChatPreviewFields(thread: Thread): ChatPreviewFields | null {
  const version = thread.updatedAt;
  const [fields, setFields] = useState<ChatPreviewFields | null>(
    () => previewCache.peek(thread.id, version) ?? null,
  );
  useEffect(() => {
    let live = true;
    const hit = previewCache.peek(thread.id, version);
    if (hit !== undefined) setFields(hit);
    void previewCache.load(thread.id, version).then((value) => {
      if (live) setFields(value);
    });
    return () => {
      live = false;
    };
  }, [thread.id, version]);
  return fields;
}

/** Messages drawn in the card. It opens at the bottom, so older ones would only cost render time. */
const TRANSCRIPT_TAIL = 30;
/** Still "at the bottom": new output keeps the card pinned there. */
const PIN_PX = 80;

/** The full chat, read once when the card opens and again when the chat moves. */
function useFullThread(thread: Thread): Thread | null {
  const [full, setFull] = useState<Thread | null>(null);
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
  return full && full.id === thread.id ? full : null;
}

function CardTranscript({
  thread,
  liveParts,
  onOpenThread,
}: {
  thread: Thread;
  liveParts: Thread['messages'][number]['parts'];
  onOpenThread: (ref: string) => void;
}) {
  const streaming = (thread.status === 'running' || thread.status === 'queued') && (liveParts?.length ?? 0) > 0;
  const start = Math.max(0, thread.messages.length - TRANSCRIPT_TAIL);
  return (
    <>
      {thread.messages.slice(start).map((m, k) => {
        const i = start + k;
        return m.role === 'agent' ? (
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
              artifactIdPrefix={`hover-${i}`}
              onOpenThread={onOpenThread}
            />
          </div>
        ) : m.role === 'user' && m.text ? (
          <div key={`${m.ts}-${i}`} className="msg user">
            <div className="msg-user-body">
              <UserMessageText
                text={m.text}
                threadId={thread.id}
                worktreePath={thread.worktreePath}
                onThreadLinkClick={onOpenThread}
              />
            </div>
          </div>
        ) : null;
      })}
      {streaming ? (
        <div className="msg agent">
          <AgentMessage
            text=""
            parts={liveParts}
            agent={thread.agent}
            model={thread.model}
            threadId={thread.id}
            worktreePath={thread.worktreePath}
            artifactIdPrefix="hover-live"
            streaming
          />
        </div>
      ) : null}
    </>
  );
}

/**
 * Hover card: the chat's status, title and details, then its transcript
 * (read-only, last messages) scrolled to the bottom and following new output
 * while it stays there. A click anywhere in the card opens the chat, except
 * on a link or control (they keep their own action) or after selecting text.
 */
export function ChatPreviewCardBody({ thread, onOpenThread }: { thread: Thread; onOpenThread: (ref: string) => void }) {
  const live = useLiveThread(thread.id);
  const fields = useChatPreviewFields(thread);
  const full = useFullThread(thread);
  const model = chatPreviewModel(thread, { fields, liveParts: live.parts });
  const meta = [model.branch, model.pr ? `#${model.pr.number} ${model.pr.label}` : null].filter(Boolean);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [full, live.parts, model.reply]);
  return (
    <div
      className="chat-preview is-clickable"
      onClick={(e) => {
        if ((e.target as Element).closest('a, button, input, textarea, select, summary, [role="button"]')) return;
        if (window.getSelection()?.toString()) return;
        onOpenThread(thread.id);
      }}
    >
      <div className="chat-preview-head">
        <ThreadStatusIcon status={model.status} blockedReason={model.blockedReason} />
        <span className="chat-preview-title" title={model.title}>
          {model.title}
        </span>
        <time
          className="chat-preview-age"
          dateTime={model.lastActivityAt}
          title={`Last activity ${new Date(model.lastActivityAt).toLocaleString()}`}
        >
          {model.lastActivityLabel}
        </time>
      </div>
      <div className="chat-preview-meta">
        <AgentKindIcon agent={thread.agent} acpHarness={thread.acpHarness} />
        <span>{model.agentLabel}</span>
        {meta.map((m) => (
          <span key={m} className="chat-preview-meta-item" title={m ?? undefined}>
            {m}
          </span>
        ))}
      </div>
      {model.blockedReason ? <p className="chat-preview-blocked">{model.blockedReason}</p> : null}
      {model.progress ? (
        <div className="chat-preview-progress">
          <ActivityMark tone={model.status === 'queued' ? 'queued' : 'active'} size="sm" />
          <span>{model.progress}</span>
        </div>
      ) : null}
      <div
        ref={scrollRef}
        className="chat chat-preview-transcript"
        onScroll={(e) => {
          const el = e.currentTarget;
          pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < PIN_PX;
        }}
      >
        <NoChatPreview>
          {full ? (
            <CardTranscript thread={full} liveParts={live.parts} onOpenThread={onOpenThread} />
          ) : model.reply ? (
            // The latest reply from the list row until the transcript lands.
            <div className="msg agent">
              <MarkdownMessage text={model.reply} threadId={thread.id} worktreePath={thread.worktreePath} />
            </div>
          ) : (
            <p className="chat-preview-empty">{model.replyLoading ? 'Loading…' : 'No messages yet.'}</p>
          )}
        </NoChatPreview>
      </div>
    </div>
  );
}

function ChatPreviewHost({
  intent,
  threadsRef,
  onOpen,
}: {
  intent: HoverIntent<Payload>;
  threadsRef: { current: Thread[] };
  onOpen: (ref: string) => void;
}) {
  const state = useHoverIntentState(intent);
  useWheelCancelsHover(intent);
  const payload = state.payload;
  const thread = payload ? threadsRef.current.find((t) => t.id === payload.id) ?? null : null;
  if (!payload || !thread) return null;
  return (
    <HoverCard
      anchor={payload.anchor}
      prefer={payload.prefer}
      width={460}
      className="chat-preview-card"
      label={`Preview of ${thread.title || 'chat'}`}
      onEnter={intent.enterCard}
      onLeave={intent.leaveCard}
      onDismiss={intent.close}
    >
      <ChatPreviewCardBody
        thread={thread}
        onOpenThread={(ref) => {
          intent.close();
          onOpen(ref);
        }}
      />
    </HoverCard>
  );
}

export function ChatPreviewProvider({
  threads,
  archived,
  onOpen,
  children,
}: {
  threads: Thread[];
  archived: Thread[];
  /** A chat link clicked inside the card. */
  onOpen: (ref: string) => void;
  children: ReactNode;
}) {
  const intent = useMemo(
    () => createHoverIntent<Payload>({ isLive: (p) => p.anchor.isConnected }),
    [],
  );
  const threadsRef = useRef<Thread[]>([]);
  threadsRef.current = useMemo(() => [...threads, ...archived], [threads, archived]);
  const api = useMemo<ChatPreviewApi>(
    () => ({
      trigger(ref, opts) {
        const prefer = opts?.prefer ?? 'below';
        // Resolve on hover, not at render: memoized markdown links outlive list refreshes.
        const props = hoverTriggerProps(intent, `chat:${ref}`, (anchor) => {
          const id = resolveChatRef(threadsRef.current, ref)?.id ?? '';
          return { id, anchor, prefer };
        });
        return {
          ...props,
          onMouseEnter: (e) => {
            if (resolveChatRef(threadsRef.current, ref)) props.onMouseEnter(e);
          },
          onFocus: (e) => {
            if (resolveChatRef(threadsRef.current, ref)) props.onFocus(e);
          },
        };
      },
    }),
    [intent],
  );
  return (
    <ChatPreviewContext.Provider value={api}>
      {children}
      <ChatPreviewHost intent={intent} threadsRef={threadsRef} onOpen={onOpen} />
    </ChatPreviewContext.Provider>
  );
}
