import { isInternalAgentStatusText, lastAssistantMessageText } from '../agents/message-parts.js';
import type { Thread, ThreadMessage } from '../types/thread.js';

/** Enough markdown for a ~12-line hover card that scrolls; never a transcript. */
export const CHAT_PREVIEW_REPLY_MAX = 4000;

/**
 * What a chat-reference hover card needs beyond the slim list row: the
 * latest assistant reply (the list caps its preview at a few hundred chars)
 * and when the chat last moved. Nothing else crosses IPC on hover.
 */
export interface ChatPreviewFields {
  id: string;
  /** Latest assistant reply as markdown, clipped. Empty before the first reply. */
  reply: string;
  replyAt: string | null;
  replyClipped: boolean;
  /** Newest message timestamp, else `updatedAt`. */
  lastActivityAt: string;
}

function replyText(m: ThreadMessage): string {
  const text = (lastAssistantMessageText(m.parts) || m.text || '').trim();
  return text && !isInternalAgentStatusText(text) ? text : '';
}

/** Clip without leaving a code fence open (it would swallow the rest of the card). */
export function clipPreviewMarkdown(text: string, max = CHAT_PREVIEW_REPLY_MAX): string {
  if (text.length <= max) return text;
  let head = text.slice(0, max).replace(/\s+\S*$/, '');
  const fences = head.match(/^\s*```/gm)?.length ?? 0;
  if (fences % 2 === 1) head += '\n```';
  return `${head}\n\n…`;
}

export function chatPreviewFields(thread: Thread): ChatPreviewFields {
  const messages = thread.messages ?? [];
  let reply = '';
  let replyAt: string | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'agent' || m.origin) continue;
    const text = replyText(m);
    if (!text) continue;
    reply = text;
    replyAt = m.ts ?? null;
    break;
  }
  const clipped = clipPreviewMarkdown(reply);
  return {
    id: thread.id,
    reply: clipped,
    replyAt,
    replyClipped: clipped !== reply,
    lastActivityAt: messages[messages.length - 1]?.ts || thread.updatedAt,
  };
}
