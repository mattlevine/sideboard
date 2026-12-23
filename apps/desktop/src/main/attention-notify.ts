import {
  attentionOneLine,
  chatAttention,
  failureReason,
  isGlobalThread,
  latestAgentReplyText,
  latestPendingPlanQuestions,
  worktreeDisplayLabelForGroup,
  type AttentionNote,
  type NotificationPrefs,
  type Thread,
} from '@sideboard-ai/core';

/**
 * Desktop notifications from attention changes (`attentionNotes`). The phone
 * push watch decides from the same notes. Electron stays out of this file so
 * the policy is testable; `index.ts` shows what {@link AttentionNotifier} emits.
 */

/** One notification. `chatId` set: clicking opens that chat. Null: clicking opens Needs you. */
export type DesktopNotice = { title: string; body: string; chatId: string | null };

export type NoticeItem = AttentionNote & { place: string; text: string };

/** Window state at the moment a note arrives. */
export type NotifyFocus = { focused: boolean; visibleChatId: string | null };

/**
 * Which notes to show. Needs input and failed follow their toggles and stay
 * quiet only for the chat you are looking at. Finished shows only while
 * Sideboard is in the background.
 */
export function noteWanted(note: AttentionNote, prefs: NotificationPrefs, focus: NotifyFocus): boolean {
  const watching = focus.focused && focus.visibleChatId === note.chatId;
  if (note.kind === 'needs_input') return prefs.needsInput && !watching;
  if (note.kind === 'failed') return prefs.failed && !watching;
  return prefs.finished && !focus.focused;
}

/** Title for a chat: the orchestrator's name, or the workspace's. */
export function noticePlace(thread: Thread): string {
  if (isGlobalThread(thread)) return thread.title?.trim() || 'Orchestrator';
  return worktreeDisplayLabelForGroup([thread]) || thread.title?.trim() || 'Workspace';
}

/** Body for a chat: the question, the error, or the reply, in one line. */
export function noticeText(thread: Thread, kind: AttentionNote['kind']): string {
  if (kind === 'needs_input') {
    const pending = latestPendingPlanQuestions({
      messages: thread.messages ?? [],
      agentBlock: thread.agentBlock,
      dismissedQuestionSignature: thread.dismissedQuestionSignature,
      status: thread.status,
    });
    const question = pending?.questions[0]?.question?.trim();
    if (question) return attentionOneLine(question, 160);
  }
  if (kind === 'finished') return attentionOneLine(latestAgentReplyText(thread), 160) || 'Finished';
  // A failed note is about the error or CI, never the completion verdict.
  const state = chatAttention(thread, { doneWhen: kind !== 'failed' });
  // An error event can arrive before the store records the error.
  if (kind === 'failed' && state.attention !== 'failed') return attentionOneLine(failureReason(thread), 160);
  return attentionOneLine(state.reason || (kind === 'failed' ? 'Failed' : 'Needs input'), 160);
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * One notification for a batch. A single chat: its name and its line. A
 * burst: "3 agents need you" (or "… finished"), naming them, and clicking
 * opens Needs you.
 */
export function composeNotice(items: NoticeItem[]): DesktopNotice | null {
  const unique = new Map<string, NoticeItem>();
  for (const item of items) {
    const prior = unique.get(item.chatId);
    // For one chat: needs input, then failed (an unmet Done-when beside failing CI), then finished.
    if (!prior || prior.kind === 'finished' || (prior.kind === 'failed' && item.kind === 'needs_input')) unique.set(item.chatId, item);
  }
  const list = [...unique.values()];
  if (list.length === 0) return null;
  if (list.length === 1) {
    const only = list[0]!;
    return { title: only.place, body: only.text, chatId: only.chatId };
  }
  const urgent = list.filter((item) => item.kind !== 'finished');
  const names = attentionOneLine(list.map((item) => item.place).join(', '), 160);
  if (urgent.length === 0) return { title: plural(list.length, 'agent finished', 'agents finished'), body: names, chatId: null };
  return {
    title: plural(urgent.length, 'agent needs you', 'agents need you'), body: attentionOneLine(urgent.map((item) => item.place).join(', '), 160), chatId: urgent.length === 1 ? urgent[0]!.chatId : null };
}

/**
 * Collects notes for `delayMs` and shows one notification per burst. The
 * first note opens the window; later notes in the window join it.
 */
export class AttentionNotifier {
  private pending: NoticeItem[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly deps: {
      prefs: () => NotificationPrefs;
      focus: () => NotifyFocus;
      thread: (id: string) => Thread | null;
      show: (notice: DesktopNotice) => void;
      delayMs?: number;
    },
  ) {}

  push(notes: AttentionNote[]): void {
    const prefs = this.deps.prefs();
    const focus = this.deps.focus();
    for (const note of notes) {
      if (!noteWanted(note, prefs, focus)) continue;
      const thread = this.deps.thread(note.chatId);
      if (!thread || thread.status === 'archived') continue;
      this.pending.push({ ...note, place: noticePlace(thread), text: noticeText(thread, note.kind) });
    }
    if (this.pending.length === 0 || this.timer) return;
    this.timer = setTimeout(() => this.flush(), this.deps.delayMs ?? 1500);
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const notice = composeNotice(this.pending);
    this.pending = [];
    if (notice) this.deps.show(notice);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending = [];
  }
}

/** Where a clicked notification should land: a chat, or Needs you (`chatId: null`). */
export type AttentionOpen = { chatId: string | null };

/**
 * A clicked notification's destination, held until the renderer takes it.
 * The click may recreate a closed window whose renderer is not listening
 * yet, so the request always waits here; the `app:open-attention` event only
 * tells a live renderer to take it now, and a renderer that mounts later
 * takes it on start (the same handoff as `deep-link:take`).
 */
export class AttentionOpenQueue {
  private pending: AttentionOpen | null = null;

  push(request: AttentionOpen): void {
    this.pending = request;
  }

  take(): AttentionOpen | null {
    const request = this.pending;
    this.pending = null;
    return request;
  }
}
