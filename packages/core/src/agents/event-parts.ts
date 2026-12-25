/** Edits to a turn's events and parts that message-parts.ts applies or re-exports. */
import type { AgentEvent, MessagePart } from '../types/thread.js';

/** Attach a Cursor/Claude/Codex nested-stream parent without clobbering one already set. */
export function withEventParentId(event: AgentEvent, parentId?: string): AgentEvent {
  if (!parentId) return event;
  if (
    event.type === 'stdout' ||
    event.type === 'thinking' ||
    event.type === 'tool_use' ||
    event.type === 'tool_result'
  ) {
    return { ...event, parentId: event.parentId ?? parentId };
  }
  return event;
}

export function withEventsParentId(events: AgentEvent[], parentId?: string): AgentEvent[] {
  if (!parentId) return events;
  return events.map((event) => withEventParentId(event, parentId));
}

/** Drop the last copy of `data` from the newest top-level text that holds it. */
export function retractText(parts: MessagePart[], data: string): MessagePart[] {
  for (let i = parts.length - 1; data && i >= 0; i--) {
    const part = parts[i]!;
    if (part.type !== 'text' || part.parentId) continue;
    const at = part.text.lastIndexOf(data);
    if (at < 0) continue;
    const text = part.text.slice(0, at) + part.text.slice(at + data.length);
    const next = [...parts];
    if (text) next[i] = { ...part, text };
    else next.splice(i, 1);
    return next;
  }
  return parts;
}
