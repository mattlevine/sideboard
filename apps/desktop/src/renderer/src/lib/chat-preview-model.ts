import type { ChatPreviewFields, MessagePart, Thread, ThreadStatus } from '@sideboard-ai/core';
import { latestVisibleMessageText, visibleAgentBlock } from '@sideboard/home-board';
import { liveActivitySummary } from '@sideboard/message-parts';
import { agentKindLabel } from './agent-kind-label';

/** What the chat-reference hover card shows. */
export interface ChatPreviewModel {
  id: string;
  title: string;
  agentLabel: string;
  status: ThreadStatus;
  blockedReason: string | null;
  /** A pending ask_user: its questions (markdown), drawn in place of the reason line. */
  askQuestions: Array<{ question: string; header?: string }> | null;
  branch: string | null;
  pr: { number: string; label: string; url: string } | null;
  /** Running / queued only: the last tool or thinking line. */
  progress: string | null;
  /** Markdown. The list preview until the hover fetch lands. */
  reply: string;
  replyLoading: boolean;
  lastActivityAt: string;
  lastActivityLabel: string;
}

/** Same match as opening a `sideboard://chat/<ref>` link: id, id prefix, branch, title. */
export function resolveChatRef<T extends Pick<Thread, 'id' | 'branchName' | 'title'>>(
  threads: readonly T[],
  ref: string,
): T | null {
  const needle = ref.trim();
  if (!needle) return null;
  return (
    threads.find((t) => t.id === needle) ??
    threads.find(
      (t) => t.id.startsWith(needle) || t.branchName === needle || t.title === needle,
    ) ??
    null
  );
}

export function relativeAge(iso: string, now: number): string {
  const ms = now - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return '';
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function prOf(thread: Thread): ChatPreviewModel['pr'] {
  const url = thread.prUrl?.trim();
  const num = url?.match(/\/pull\/(\d+)/)?.[1];
  if (!url || !num) return null;
  const state = (thread.prState ?? '').toUpperCase();
  const label =
    state === 'MERGED'
      ? 'Merged'
      : state === 'CLOSED'
        ? 'Closed'
        : thread.prIsDraft
          ? 'Draft'
          : thread.prReviewDecision === 'APPROVED'
            ? 'Approved'
            : 'Open';
  return { number: num, label, url };
}

function branchOf(thread: Thread): string | null {
  const branch = thread.branchName?.trim();
  if (!branch || thread.sourceType === 'orchestration') return null;
  return branch;
}

export function chatPreviewModel(
  thread: Thread,
  extra: {
    fields?: ChatPreviewFields | null;
    liveParts?: MessagePart[];
    now?: number;
  } = {},
): ChatPreviewModel {
  const now = extra.now ?? Date.now();
  const block = visibleAgentBlock(thread);
  const active = thread.status === 'running' || thread.status === 'queued';
  const parts = extra.liveParts ?? [];
  const progress = active
    ? liveActivitySummary(parts, { queued: thread.status === 'queued' })
    : null;
  const fields = extra.fields ?? null;
  const fallback = latestVisibleMessageText(thread.messages);
  const lastActivityAt =
    [fields?.lastActivityAt, thread.messages.at(-1)?.ts, thread.updatedAt]
      .filter((v): v is string => Boolean(v))
      .sort()
      .at(-1) ?? thread.updatedAt;
  return {
    id: thread.id,
    title: thread.title?.trim() || 'Untitled',
    agentLabel: agentKindLabel(thread.agent, thread.acpHarness),
    status: thread.status,
    blockedReason: block?.reason?.trim() || null,
    askQuestions:
      block?.source === 'ask_user' && block.questions?.some((q) => q.question?.trim())
        ? block.questions.map(({ question, header }) => (header?.trim() ? { question, header: header.trim() } : { question }))
        : null,
    branch: branchOf(thread),
    pr: prOf(thread),
    progress,
    reply: fields ? fields.reply : fallback,
    replyLoading: !fields,
    lastActivityAt,
    lastActivityLabel: relativeAge(lastActivityAt, now),
  };
}
