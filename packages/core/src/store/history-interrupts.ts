import type { MessagePart, Thread, ThreadMessage } from '../types/thread.js';

/**
 * Tell a person's interrupt apart from a real tool error in the chat archive,
 * for `sideboard history signals`. Messages keep no stop reason, so this reads
 * the error text, what was saved around it, and the chat's stop record.
 */

/**
 * Tool results that only a stop leaves: Claude Code's interrupt marker,
 * OpenCode's aborted tool, and a bare `aborted` tool output.
 */
const INTERRUPT_TEXT_RE = /^\[Request interrupted by user|^Tool execution aborted\b|^aborted(?: by user)?\.?$/i;

/**
 * Errors a killed agent process leaves on its in-flight tool (MCP
 * `Connection closed`, an aborted permission prompt, Claude Code's call that
 * never got its result). A Sideboard restart or a real host failure leaves the
 * same text.
 */
const CUT_OFF_TEXT_RE =
  /\bConnection closed\b|\bAbortError\b|\bstream closed before\b|\binterrupted before a result was received\b/i;

/**
 * Most a mid-turn send takes between saving the cut-off turn and the person's
 * message (this Mac: under 300 ms). A restart, or Stop then typing, takes longer.
 * A mid-turn send that triggers auto-compact can miss this window; the error
 * then counts as a sideboard signal, the safe direction.
 */
const SEND_NOW_GAP_MS = 2_000;

/** Clock slack between the stop record and the turn the stop saved. */
const STOP_SKEW_MS = 1_000;

/** Nothing after `index` produced output: no text, and later tools have no result or were cut off too. */
function turnEndedAt(parts: MessagePart[], index: number): boolean {
  return parts.slice(index + 1).every((p) => {
    if (p.type === 'tool') return !p.result?.trim() || (p.status === 'error' && CUT_OFF_TEXT_RE.test(p.result));
    return p.type === 'thinking' || !p.text.trim();
  });
}

/**
 * True when Stop, `stop_chat`, or `force_stop` stopped this chat on purpose.
 * Read from the stop record (`kind: 'stop'`), never from the note's text; a
 * crash stop (`kind: 'crash'`) is a failure. Archive drops the record but
 * keeps a deliberate stop's real reason as `lastError` (`lastErrorOnArchive`);
 * nothing else leaves `lastError` on an archived chat.
 */
export function isDeliberateStop(thread: Pick<Thread, 'status' | 'stop' | 'lastError'>): boolean {
  if (thread.status === 'stopped') return thread.stop?.kind === 'stop';
  return thread.status === 'archived' && !thread.stop && Boolean(thread.lastError?.trim());
}

/**
 * True when `message` is the turn a deliberate stop cut off: the chat's last
 * message, saved at or after `stop.at` as the stopped turn unwound. Any later
 * status clears the stop record, so no turn ran after it. A turn saved before
 * the stop (Stop on an idle chat) is not it. Without a stop time (an archived
 * chat) nothing places the turn after the stop, so its errors still count.
 */
export function isStoppedTurn(
  thread: Pick<Thread, 'status' | 'stop' | 'lastError'>,
  message: ThreadMessage,
  next: ThreadMessage | undefined,
): boolean {
  if (next || message.role !== 'agent' || !isDeliberateStop(thread)) return false;
  const stopAt = Date.parse(thread.stop?.at ?? '');
  return Number.isFinite(stopAt) && Date.parse(message.ts) >= stopAt - STOP_SKEW_MS;
}

/**
 * True when a person's Stop, a deliberate stop, or a mid-turn message caused
 * the tool error `text` on `message.parts[index]`. Stop kills the agent
 * process, so its in-flight tool fails. A cut-off error counts when the turn
 * ended at it and either a deliberate stop saved that turn (`stoppedTurn`) or
 * the person's message was saved right after it: a mid-turn send does both in
 * one unwind, while a Sideboard restart leaves a gap.
 */
export function isInterruptedToolResult(
  text: string,
  message: ThreadMessage,
  index: number,
  next: ThreadMessage | undefined,
  stoppedTurn = false,
): boolean {
  if (INTERRUPT_TEXT_RE.test(text)) return true;
  if (!CUT_OFF_TEXT_RE.test(text) || !turnEndedAt(message.parts ?? [], index)) return false;
  if (stoppedTurn) return true;
  if (next?.role !== 'user' || next.origin === 'continue') return false;
  const gap = Date.parse(next.ts) - Date.parse(message.ts);
  return gap >= 0 && gap <= SEND_NOW_GAP_MS;
}
