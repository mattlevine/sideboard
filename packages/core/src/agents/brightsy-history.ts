/**
 * A Sideboard chat as Brightsy messages. Brightsy keeps no session, so every
 * turn sends the history again — with each past tool call and its result, so a
 * resumed chat still knows what it read, ran, and changed.
 */
import { findLastBrightsyContextSummary } from '../composer/context-compact.js';
import { brightsyMessageSize, fitBrightsyMessages } from './brightsy-budget.js';
import type { MessagePart, ThreadMessage } from '../types/thread.js';
import type { BrightsyMessage, BrightsyToolCall } from './brightsy-protocol.js';

/** Whole history, in characters of JSON. */
export const BRIGHTSY_HISTORY_MAX_CHARS = 160_000;
/** Messages this recent keep full tool results; older ones are shortened. */
const RECENT_MESSAGES = 6;
const RECENT_RESULT_CHARS = 8_000;
const OLD_RESULT_CHARS = 1_500;
const RECENT_ARG_CHARS = 8_000;
const OLD_ARG_CHARS = 500;

export const NO_RESULT_RECORDED =
  'No result was recorded: the turn ended before this tool finished.';

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[${text.length - max} more characters]`;
}

/** Arguments must stay valid JSON, so long strings are cut before encoding. */
function encodeArgs(input: Record<string, unknown> | undefined, max: number): string {
  return JSON.stringify(input ?? {}, (_key, value: unknown) =>
    typeof value === 'string' ? clip(value, max) : value,
  );
}

/** Function names another harness stored may not be legal here. */
export function brightsyFunctionName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128) || 'tool';
}

const userText = (text: string): BrightsyMessage => ({
  role: 'user',
  content: [{ type: 'text', text }],
});

function agentMessages(
  message: ThreadMessage,
  recent: boolean,
  nextId: () => string,
): BrightsyMessage[] {
  const parts: MessagePart[] = message.parts?.length
    ? message.parts
    : [{ type: 'text', text: message.text }];
  const out: BrightsyMessage[] = [];
  let text = '';
  let calls: BrightsyToolCall[] = [];
  let results: BrightsyMessage[] = [];
  const flush = () => {
    if (calls.length > 0) {
      out.push({ role: 'assistant', content: text || null, tool_calls: calls }, ...results);
    } else if (text.trim()) {
      out.push({ role: 'assistant', content: text });
    }
    text = '';
    calls = [];
    results = [];
  };
  for (const part of parts) {
    if (part.parentId) continue;
    if (part.type === 'text') {
      // Text after tool calls is the model's next step.
      if (calls.length > 0) flush();
      text += part.text;
    } else if (part.type === 'tool') {
      const id = nextId();
      const name = brightsyFunctionName(part.name);
      calls.push({
        id,
        type: 'function',
        function: { name, arguments: encodeArgs(part.input, recent ? RECENT_ARG_CHARS : OLD_ARG_CHARS) },
      });
      const result = part.result ?? (part.status === 'done' ? '' : NO_RESULT_RECORDED);
      results.push({
        role: 'tool',
        tool_call_id: id,
        name,
        content: clip(result, recent ? RECENT_RESULT_CHARS : OLD_RESULT_CHARS),
      });
    }
  }
  flush();
  return out;
}

const sizeOf = (rows: BrightsyMessage[]) => rows.reduce((n, row) => n + brightsyMessageSize(row), 0);

/**
 * Prior turns for the next request. `messages` is the stored chat; a trailing
 * user message is the turn being sent now and is left out. History starts after
 * the last successful `summarize_context` (Brightsy's own compaction), and the
 * oldest messages are dropped past the budget. The newest is shortened to fit.
 */
export function brightsyHistory(
  messages: readonly ThreadMessage[],
  opts?: { maxChars?: number },
): BrightsyMessage[] {
  const prior = messages.at(-1)?.role === 'user' ? messages.slice(0, -1) : [...messages];
  const summary = findLastBrightsyContextSummary(prior);
  const tail = summary ? prior.slice(summary.index + 1) : prior;
  const head: BrightsyMessage[] = summary ? [userText(`## Prior summary\n${summary.text}`)] : [];

  let count = 0;
  const nextId = () => `call_h${++count}`;
  // Grouped by stored message, so a tool call is never separated from its result.
  const groups = tail.map((message, i) => {
    const recent = i >= tail.length - RECENT_MESSAGES;
    const rows: BrightsyMessage[] =
      message.role === 'agent'
        ? agentMessages(message, recent, nextId)
        : message.text.trim()
          ? [userText(message.role === 'summary' ? `## Prior summary\n${message.text}` : message.text)]
          : [];
    return { pinned: message.role === 'summary', rows, size: sizeOf(rows) };
  });

  const budget = opts?.maxChars ?? BRIGHTSY_HISTORY_MAX_CHARS;
  // The newest message is always sent, so it must not be able to fill the budget
  // alone; a quarter is left for the request it answered.
  const newest = groups.at(-1);
  if (newest && newest.rows[0]?.role === 'assistant' && newest.size > budget * 0.75) {
    newest.rows = fitBrightsyMessages(newest.rows, Math.floor(budget * 0.75));
    newest.size = sizeOf(newest.rows);
  }
  let used = JSON.stringify(head).length;
  for (const group of groups) if (group.pinned) used += group.size;
  const keep = groups.map((g) => g.pinned);
  for (let i = groups.length - 1; i >= 0; i--) {
    if (keep[i]) continue;
    // Stop at the first that does not fit: the history stays contiguous.
    if (used + groups[i]!.size > budget && i < groups.length - 1) break;
    used += groups[i]!.size;
    keep[i] = true;
  }
  const dropped = keep.filter((k) => !k).length;
  if (dropped > 0) {
    head.push(userText(`(${dropped} older message${dropped === 1 ? '' : 's'} omitted for length)`));
  }
  // A summary or one long request can still be over.
  return fitBrightsyMessages([...head, ...groups.flatMap((g, i) => (keep[i] ? g.rows : []))], budget);
}
