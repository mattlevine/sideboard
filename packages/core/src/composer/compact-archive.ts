import { isInternalAgentStatusText, lastAssistantMessageText } from '../agents/message-parts.js';
import type { ThreadMessage } from '../types/thread.js';

/**
 * The compacted archive (`Thread.compactedMessages`): what a turn keeps after
 * it leaves `Thread.messages`. Chat search and "show earlier" read it; the
 * session seed and occupancy do not.
 */

/** Tool calls that put a pane in the side column (present_*, show_plan, Brightsy artifacts). */
const PRESENTING_TOOL_RE = /(?:^|__|\.)(?:present_artifact|present_schema|present_files|show_plan|create_artifact|update_artifact)$/i;

/**
 * User / agent prose from a turn that is about to leave {@link Thread.messages}.
 * Drops tools, thinking, continue notes, prior summaries, and empty bodies so
 * the archive stays searchable without re-inflating occupancy. Calls that
 * presented a side column pane stay: the archive is the only copy of that
 * artifact, and the desktop's Artifacts menu reopens it from here.
 */
export function compactArchiveProse(message: ThreadMessage): ThreadMessage | null {
  if (message.origin === 'continue') return null;
  if (message.role === 'summary') return null;
  let text = (message.text ?? '').trim();
  if (!text && message.role === 'agent') {
    text = lastAssistantMessageText(message.parts).trim();
  }
  const presented =
    message.role === 'agent'
      ? (message.parts ?? []).filter((part) => part.type === 'tool' && PRESENTING_TOOL_RE.test(part.name))
      : [];
  if (isInternalAgentStatusText(text)) text = '';
  if (!text && !presented.length) return null;
  return {
    role: message.role,
    text,
    ts: message.ts,
    ...(presented.length ? { parts: presented } : {}),
    ...(message.usage ? { usage: message.usage } : {}),
  };
}

/** Prose rows to append when `older` is replaced by a summary. */
export function messagesForCompactArchive(older: ThreadMessage[]): ThreadMessage[] {
  const out: ThreadMessage[] = [];
  for (const message of older) {
    const prose = compactArchiveProse(message);
    if (prose) out.push(prose);
  }
  return out;
}

export function appendCompactedMessages(
  existing: ThreadMessage[] | undefined,
  older: ThreadMessage[],
): ThreadMessage[] {
  const next = messagesForCompactArchive(older);
  if (!existing?.length) return next;
  if (!next.length) return existing;
  return [...existing, ...next];
}
