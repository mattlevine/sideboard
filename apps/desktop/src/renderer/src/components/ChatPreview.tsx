import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import type { WorktreeListBadge } from '@sideboard/home-board';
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
import { AgentKindIcon } from './AgentKindIcon';
import { ChatTranscript, type ChatTranscriptHandlers } from './ChatTranscript';
import { shouldShowStreamingTurn } from '../lib/visible-follow-up-queue';
import { HoverCard } from './HoverCard';
import { InlineMarkdown } from './InlineMarkdown';
import { MarkdownMessage } from './MarkdownMessage';
import { ThreadStatusIcon } from './ThreadStatusIcon';
import { chatAttentionView } from '../lib/attention-view';
import { isGlobalThread } from '../lib/global-workspace';
import { WorktreeCardPrButton, WorktreeCardTopLive } from './WorktreeCardParts';
import { prBadgeFor, usePrViewer } from '../lib/pr-viewer';
import '../styles/chat-preview.css';

type Prefer = 'below' | 'right';
type Payload = {
  id: string;
  anchor: HTMLElement;
  prefer: Prefer;
  worktree: boolean;
  /** The sidebar row's path-to-merge badge (workspace chats). */
  prBadge: WorktreeListBadge | null;
};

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

/** Still "at the bottom": new output keeps the card pinned there. */
const PIN_PX = 80;
const NONE: never[] = [];

/**
 * The full chat, read when the card opens and again when its status changes
 * (a turn started or ended). Output inside a turn comes from the live-paint
 * stream, so saves during a turn do not re-read the transcript. `delayMs`
 * holds the read for a card that opens at once (the workspace hover card), so
 * moving the mouse past rows reads nothing.
 */
function useFullThread(thread: Thread, delayMs = 0): Thread | null {
  const [full, setFull] = useState<Thread | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => {
      void window.sideboard
        .getThread(thread.id)
        .then((t) => {
          if (alive && t) setFull(t);
        })
        .catch(() => undefined);
    };
    const timer = delayMs > 0 ? window.setTimeout(load, delayMs) : null;
    if (timer == null) load();
    return () => {
      alive = false;
      if (timer != null) window.clearTimeout(timer);
    };
  }, [thread.id, thread.status, delayMs]);
  return full && full.id === thread.id ? full : null;
}

/**
 * The chat's own transcript (`ChatTranscript`, as in the chat view), read-only:
 * no composer, plan card, fork or attach. Links open the chat.
 */
function CardTranscript({ thread, status, onOpenThread }: { thread: Thread; status: Thread['status']; onOpenThread: (ref: string) => void }) {
  const live = useLiveThread(thread.id);
  const liveParts = live.parts;
  const showStreaming = shouldShowStreamingTurn({
    status,
    liveOutput: live.output,
    livePartCount: liveParts.length,
    turnStartedAt: live.startedAt,
  });
  const lastAgentMessageIndex = useMemo(() => {
    for (let i = thread.messages.length - 1; i >= 0; i--) if (thread.messages[i]!.role === 'agent' && !thread.messages[i]!.origin) return i;
    return -1;
  }, [thread.messages]);
  const fallbackDurations = useMemo(() => {
    let lastUserTs: string | undefined;
    return thread.messages.map((m) => {
      if (m.role === 'user') lastUserTs = m.ts;
      return m.role === 'agent' && lastUserTs ? Math.max(0, new Date(m.ts).getTime() - new Date(lastUserTs).getTime()) : undefined;
    });
  }, [thread.messages]);
  const openRef = useRef(onOpenThread);
  openRef.current = onOpenThread;
  const handlersRef = useRef<ChatTranscriptHandlers>({
    onOpenThreadLink: (ref) => openRef.current(ref),
    // Anything that would act in the chat opens it instead.
    openRightPane: () => openRef.current(thread.id),
    onSelectFile: () => openRef.current(thread.id),
    onRevealDirectory: () => openRef.current(thread.id),
    attachToChat: () => undefined,
    forkToTab: () => undefined,
    requestForkWorkspace: () => undefined,
  });
  return (
    <ChatTranscript
      messages={thread.messages}
      compactedMessages={thread.compactedMessages ?? NONE}
      peerNotes={thread.peerNotes}
      forceRevealEarlier={false}
      fallbackDurations={fallbackDurations}
      showPlanCard={false}
      showStreaming={showStreaming}
      lastAgentMessageIndex={lastAgentMessageIndex}
      showPlanQuestions={false}
      pendingPlanQuestions={null}
      pendingTranscripts={NONE}
      pendingAttachments={NONE}
      liveOutput={live.output}
      liveParts={liveParts}
      liveUsage={live.usage ?? null}
      turnStartedAt={live.startedAt}
      forwardOccupancy={undefined}
      threadId={thread.id}
      worktreePath={thread.worktreePath}
      agent={thread.agent}
      model={thread.model}
      status={status}
      filePaths={NONE}
      canForkWorkspace={false}
      liveHasPresentPlan={false}
      handlersRef={handlersRef}
    />
  );
}

/** The chat view's empty state (same mark and heading), for a hover card: no composer, so it says to click. */
function ChatHoverEmpty({ thread }: { thread: Thread }) {
  const heading =
    thread.sourceType === 'orchestration' || isGlobalThread(thread)
      ? 'What should we orchestrate?'
      : thread.cowboy
        ? 'What are you changing on main?'
        : 'What are you working on?';
  return (
    <div className="chat-empty">
      <div className="chat-empty-mark" aria-hidden>
        <span className="chat-empty-cube" />
      </div>
      <h3>{heading}</h3>
      <p>Click to open the chat and send the first message.</p>
    </div>
  );
}

/** Links and controls inside a hover card keep their own action; so does a text selection. */
function clickOpensChat(e: ReactMouseEvent): boolean {
  if ((e.target as Element).closest('a, button, input, textarea, select, summary, [role="button"]')) return false;
  return !window.getSelection()?.toString();
}

/**
 * The chat itself for a hover card: the chat view's transcript, read-only, no
 * composer, scrolled to the bottom and following new output while it stays
 * there. A click on it (not on a link or control) opens the chat. Used by the
 * chat hover card and by the workspace hover card when it has one chat.
 */
export function ChatHoverTranscript({
  thread,
  onOpenThread,
  className,
  loadDelayMs = 0,
}: {
  thread: Thread;
  onOpenThread: (ref: string) => void;
  className?: string;
  /** Wait this long before reading the transcript (a card that opens with no hover delay). */
  loadDelayMs?: number;
}) {
  const live = useLiveThread(thread.id);
  const fields = useChatPreviewFields(thread);
  const full = useFullThread(thread, loadDelayMs);
  const reply = chatPreviewModel(thread, { fields, liveParts: live.parts });
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [full, live.parts, reply.reply]);
  // Content keeps growing after that effect (markdown / code rendering, the card's fixed height
  // settling), so stay at the bottom on any size change while pinned.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const pin = () => {
      if (pinnedRef.current) el.scrollTop = el.scrollHeight;
    };
    const ro = new ResizeObserver(pin);
    const observeChildren = () => {
      for (const child of Array.from(el.children)) ro.observe(child);
    };
    ro.observe(el);
    observeChildren();
    const mo = new MutationObserver(() => {
      observeChildren();
      pin();
    });
    mo.observe(el, { childList: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, []);
  return (
    <div
      className={`chat-scroll chat-preview-transcript is-clickable${className ? ` ${className}` : ''}`}
      onClick={(e) => {
        e.stopPropagation();
        if (clickOpensChat(e)) onOpenThread(thread.id);
      }}
    >
      <div
        ref={scrollRef}
        className="chat"
        onScroll={(e) => {
          const el = e.currentTarget;
          pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < PIN_PX;
        }}
      >
        <NoChatPreview>
          {full && full.messages.length === 0 && live.parts.length === 0 && !live.output ? (
            <ChatHoverEmpty thread={thread} />
          ) : full ? (
            <CardTranscript thread={full} status={thread.status} onOpenThread={onOpenThread} />
          ) : reply.reply ? (
            // The latest reply from the list row until the transcript lands.
            <div className="msg agent">
              <MarkdownMessage text={reply.reply} threadId={thread.id} worktreePath={thread.worktreePath} />
            </div>
          ) : (
            reply.replyLoading ? <p className="chat-preview-empty">Loading…</p> : <ChatHoverEmpty thread={thread} />
          )}
        </NoChatPreview>
      </div>
    </div>
  );
}

/**
 * Hover card: the chat's status, title and details, then the chat itself
 * (its transcript, read-only, no composer) scrolled to the bottom and following new output
 * while it stays there. A click anywhere in the card opens the chat, except
 * on a link or control (they keep their own action) or after selecting text.
 */
export function ChatPreviewCardBody({
  thread,
  onOpenThread,
  worktree,
}: {
  thread: Thread;
  onOpenThread: (ref: string) => void;
  /**
   * A sidebar chat row: the workspace's slug and git line on top, its PR button
   * and spend below, as on the workspace hover card. Branch and PR leave the meta line.
   */
  worktree?: {
    group: Thread[];
    onOpenPr: (prThreadId: string) => void;
    onPrRequested: () => void;
    /** Same badge as the sidebar row and the workspace card (`new`, `draft`, …). */
    prBadge?: WorktreeListBadge | null;
  };
}) {
  const live = useLiveThread(thread.id);
  const fields = useChatPreviewFields(thread);
  const model = chatPreviewModel(thread, { fields, liveParts: live.parts });
  // The same PR label as the sidebar row and Board card; the branch shows here, not on the card.
  const prWord = prBadgeFor([thread], usePrViewer())?.label ?? model.pr?.label;
  const meta = worktree
    ? []
    : [model.branch, model.pr ? `#${model.pr.number} ${prWord}` : null].filter(Boolean);
  // The workspace's PR usually sits on its first chat, not on every nested one.
  const prThread = worktree ? (worktree.group.find((t) => t.prUrl) ?? thread) : thread;
  return (
    <div
      className="chat-preview is-clickable"
      onClick={(e) => {
        if (clickOpensChat(e)) onOpenThread(thread.id);
      }}
    >
      <div className="chat-preview-head">
        <ThreadStatusIcon state={chatAttentionView(thread)} />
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
      {/* Keyed by workspace: switching to a sibling row in another workspace never shows the last one's git or PR. */}
      {worktree ? (
        <WorktreeCardTopLive
          key={thread.worktreePath}
          thread={thread}
          agent={thread}
          prUrl={prThread.prUrl}
          pr={
            <WorktreeCardPrButton
              thread={prThread}
              open
              compact
              badge={worktree.prBadge ?? null}
              onOpenPr={() => worktree.onOpenPr(prThread.id)}
              onPrRequested={worktree.onPrRequested}
            />
          }
        />
      ) : (
        <div className="chat-preview-meta">
          <AgentKindIcon agent={thread.agent} acpHarness={thread.acpHarness} />
          <span>{model.agentLabel}</span>
          {meta.map((m) => (
            <span key={m} className="chat-preview-meta-item" title={m ?? undefined}>
              {m}
            </span>
          ))}
        </div>
      )}
      {model.askQuestions ? (
        <div className="chat-preview-blocked chat-preview-ask">
          {model.askQuestions.map((q, index) => (
            <div key={index} className="chat-preview-ask-question">
              {q.header ? <InlineMarkdown className="chat-preview-ask-header" text={q.header} /> : null}
              <MarkdownMessage className="md ask-md" text={q.question} threadId={thread.id} worktreePath={thread.worktreePath} />
            </div>
          ))}
        </div>
      ) : model.blockedReason ? (
        <p className="chat-preview-blocked">{model.blockedReason}</p>
      ) : null}
      <ChatHoverTranscript thread={thread} onOpenThread={onOpenThread} />
    </div>
  );
}

function ChatPreviewHost({
  intent,
  threadsRef,
  onOpen,
  onOpenPr,
}: {
  intent: HoverIntent<Payload>;
  threadsRef: { current: Thread[] };
  onOpen: (ref: string) => void;
  onOpenPr?: (threadId: string) => void;
}) {
  const state = useHoverIntentState(intent);
  useWheelCancelsHover(intent);
  const payload = state.payload;
  const thread = payload ? threadsRef.current.find((t) => t.id === payload.id) ?? null : null;
  if (!payload || !thread) return null;
  const inWorktree = payload.worktree && !isGlobalThread(thread) && Boolean(thread.worktreePath);
  const group = inWorktree
    ? threadsRef.current.filter((t) => t.worktreePath === thread.worktreePath && t.status !== 'archived')
    : [];
  return (
    <HoverCard
      anchor={payload.anchor}
      prefer={payload.prefer}
      width={420}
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
        worktree={
          inWorktree
            ? {
                group,
                onOpenPr: (id) => {
                  intent.close();
                  if (onOpenPr) onOpenPr(id);
                  else onOpen(id);
                },
                onPrRequested: intent.close,
                prBadge: payload.prBadge,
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
  onOpenPr,
  children,
}: {
  threads: Thread[];
  archived: Thread[];
  /** A chat link clicked inside the card. */
  onOpen: (ref: string) => void;
  /** The PR button on a sidebar chat card (`trigger(…, { worktree: true })`). */
  onOpenPr?: (threadId: string) => void;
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
  const api = useMemo<ChatPreviewApi>(
    () => ({
      open: (ref) => onOpenRef.current(ref),
      close: () => intent.close(),
      trigger(ref, opts) {
        const prefer = opts?.prefer ?? 'below';
        const worktree = Boolean(opts?.worktree);
        const prBadge = opts?.prBadge ?? null;
        // Resolve on hover, not at render: memoized markdown links outlive list refreshes.
        const props = hoverTriggerProps(intent, `chat:${ref}`, (anchor) => {
          const id = resolveChatRef(threadsRef.current, ref)?.id ?? '';
          return { id, anchor, prefer, worktree, prBadge };
        });
        return {
          ...props,
          onMouseEnter: (e) => {
            if (resolveChatRef(threadsRef.current, ref)) props.onMouseEnter(e);
          },
          onFocus: (e) => {
            if (resolveChatRef(threadsRef.current, ref)) props.onFocus(e);
          },
          // Clicking the reference opens its chat: close the card (and any pending open) so it does
          // not cover the chat. The pointer is still on the row, so no new mouseenter reopens it.
          onClickCapture: () => intent.close(),
        };
      },
    }),
    [intent],
  );
  return (
    <ChatPreviewContext.Provider value={api}>
      {children}
      <ChatPreviewHost intent={intent} threadsRef={threadsRef} onOpen={onOpen} onOpenPr={onOpenPr} />
    </ChatPreviewContext.Provider>
  );
}
