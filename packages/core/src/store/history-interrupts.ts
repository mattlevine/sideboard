import type { MessagePart, ThreadMessage } from '../types/thread.js';

/**
 * Tell a person's interrupt apart from a real tool error in the chat archive,
 * for `sideboard history signals`. The archive keeps no per-message stop
 * reason, so this reads the error text and what was saved around it.
 */

/**
 * Tool results that only a stop leaves: Claude Code's interrupt marker,
 * OpenCode's aborted tool, and a bare `aborted` tool output.
 */
const INTERRUPT_TEXT_RE = /^\[Request interrupted by user|^Tool execution aborted\b|^aborted(?: by user)?\.?$/i;

/**
 * Transport errors a killed agent process leaves on its in-flight tool (MCP
 * `Connection closed`, an aborted permission prompt). A Sideboard restart or a
 * real host failure leaves the same text.
 */
const CUT_OFF_TEXT_RE = /\bConnection closed\b|\bAbortError\b|\bstream closed before\b/i;

/**
 * Most a mid-turn send takes between saving the cut-off turn and the person's
 * message (this Mac: under 300 ms). A restart, or Stop then typing, takes longer.
 * A mid-turn send that triggers auto-compact can miss this window; the error
 * then counts as a sideboard signal, the safe direction.
 */
const SEND_NOW_GAP_MS = 2_000;

/** Nothing after `index` produced output: no text, and later tools have no result. */
function turnEndedAt(parts: MessagePart[], index: number): boolean {
  return parts.slice(index + 1).every((p) => {
    if (p.type === 'tool') return !p.result?.trim();
    return p.type === 'thinking' || !p.text.trim();
  });
}

/**
 * True when a person's Stop or mid-turn message caused the tool error `text` on
 * `message.parts[index]`. Stop kills the agent process, so its in-flight tool
 * fails. A cut-off transport error counts only when the person's message was
 * saved right after the turn: a mid-turn send does both in one unwind, while a
 * Sideboard restart leaves a gap.
 */
export function isInterruptedToolResult(
  text: string,
  message: ThreadMessage,
  index: number,
  next: ThreadMessage | undefined,
): boolean {
  if (INTERRUPT_TEXT_RE.test(text)) return true;
  if (!CUT_OFF_TEXT_RE.test(text) || next?.role !== 'user' || next.origin === 'continue') return false;
  const gap = Date.parse(next.ts) - Date.parse(message.ts);
  return gap >= 0 && gap <= SEND_NOW_GAP_MS && turnEndedAt(message.parts ?? [], index);
}
