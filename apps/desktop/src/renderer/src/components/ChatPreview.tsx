import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { ChatPreviewFields, Thread } from '@sideboard-ai/core';
import { createChatPreviewCache } from '../lib/chat-preview-cache';
import { chatPreviewModel, resolveChatRef } from '../lib/chat-preview-model';
import { createHoverIntent, type HoverIntent } from '../lib/hover-intent';
import { useLiveThread } from '../lib/live-paint-context';
import {
  ChatPeekContext,
  ChatPreviewContext,
  NoChatPreview,
  type ChatPeekState,
  type ChatPreviewApi,
} from '../lib/chat-preview-context';
import { ChatPeekPane } from './ChatPeekPane';
import {
  hoverTriggerProps,
  useHoverIntentState,
  useWheelCancelsHover,
} from '../lib/use-hover-intent';
import { ActivityMark } from './ActivityMark';
import { AgentKindIcon } from './AgentKindIcon';
import { HoverCard } from './HoverCard';
import { MarkdownMessage } from './MarkdownMessage';
import { ThreadStatusIcon } from './ThreadStatusIcon';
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

export function ChatPreviewCardBody({
  thread,
  onOpen,
  onPeek,
}: {
  thread: Thread;
  onOpen: () => void;
  onPeek?: () => void;
}) {
  const live = useLiveThread(thread.id);
  const fields = useChatPreviewFields(thread);
  const model = chatPreviewModel(thread, { fields, liveParts: live.parts });
  const meta = [model.branch, model.pr ? `#${model.pr.number} ${model.pr.label}` : null].filter(Boolean);
  return (
    <div className="chat-preview">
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
      {model.reply ? (
        <div className="chat-preview-reply">
          <NoChatPreview>
            <MarkdownMessage text={model.reply} threadId={thread.id} worktreePath={thread.worktreePath} />
          </NoChatPreview>
        </div>
      ) : (
        <p className="chat-preview-empty">{model.replyLoading ? 'Loading…' : 'No reply yet.'}</p>
      )}
      <div className="chat-preview-actions">
        <button type="button" className="chat-preview-btn" onClick={onOpen}>
          Open
        </button>
        {onPeek ? (
          <button type="button" className="chat-preview-btn" onClick={onPeek} title="Read it here without leaving this chat">
            Peek
          </button>
        ) : null}
      </div>
    </div>
  );
}

function ChatPreviewHost({
  intent,
  threadsRef,
  onOpen,
  onPeek,
}: {
  intent: HoverIntent<Payload>;
  threadsRef: { current: Thread[] };
  onOpen: (id: string) => void;
  onPeek?: (id: string) => void;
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
      width={380}
      className="chat-preview-card"
      label={`Preview of ${thread.title || 'chat'}`}
      onEnter={intent.enterCard}
      onLeave={intent.leaveCard}
      onDismiss={intent.close}
    >
      <ChatPreviewCardBody
        thread={thread}
        onOpen={() => {
          intent.close();
          onOpen(thread.id);
        }}
        onPeek={
          onPeek
            ? () => {
                intent.close();
                onPeek(thread.id);
              }
            : undefined
        }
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
  onOpen: (id: string) => void;
  children: ReactNode;
}) {
  const intent = useMemo(
    () => createHoverIntent<Payload>({ isLive: (p) => p.anchor.isConnected }),
    [],
  );
  const threadsRef = useRef<Thread[]>([]);
  threadsRef.current = useMemo(() => [...threads, ...archived], [threads, archived]);
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const [peekId, setPeekId] = useState<string | null>(null);
  const [slots, setSlots] = useState(0);
  const registerSlot = useCallback(() => {
    setSlots((n) => n + 1);
    return () => setSlots((n) => n - 1);
  }, []);
  const closePeek = useCallback(() => setPeekId(null), []);
  const peek = useCallback((ref: string) => {
    const id = resolveChatRef(threadsRef.current, ref)?.id;
    if (id) setPeekId(id);
  }, []);
  const open = useCallback((ref: string) => {
    const id = resolveChatRef(threadsRef.current, ref)?.id ?? ref;
    setPeekId(null);
    onOpenRef.current(id);
  }, []);
  const api = useMemo<ChatPreviewApi>(
    () => ({
      peek,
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
    [intent, peek],
  );
  const all = threadsRef.current;
  const peekState = useMemo<ChatPeekState>(
    () => ({
      peekId,
      peek,
      close: closePeek,
      open,
      threadFor: (id) => all.find((t) => t.id === id) ?? null,
      registerSlot,
    }),
    [peekId, peek, closePeek, open, all, registerSlot],
  );
  const overlayThread = peekId && slots === 0 ? peekState.threadFor(peekId) : null;
  return (
    <ChatPreviewContext.Provider value={api}>
      <ChatPeekContext.Provider value={peekState}>
        {children}
        {overlayThread ? (
          <ChatPeekPane
            thread={overlayThread}
            variant="overlay"
            onOpen={() => open(overlayThread.id)}
            onClose={closePeek}
          />
        ) : null}
      </ChatPeekContext.Provider>
      <ChatPreviewHost intent={intent} threadsRef={threadsRef} onOpen={open} onPeek={peek} />
    </ChatPreviewContext.Provider>
  );
}
