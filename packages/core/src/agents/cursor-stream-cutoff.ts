/**
 * Cursor dropped the model stream. Same class as `Connection stalled`.
 * Not a generic 500, "model unavailable", a feature gate, or the user hitting
 * Stop (that is run status `cancelled`, exit 0).
 */
const CURSOR_STREAM_CUTOFF =
  /nghttp2|premature close|\[unavailable\]\s+error\b|http\/2 stream closed|\bcancel \(0x8\)|error code cancel\b/i;

/**
 * Where the turn was when the idle guard tripped.
 * - `after_tool`: a tool finished and the model never replied to it (Grok and
 *   similar go quiet; the SDK never closes).
 * - `during_tool`: a tool started and never finished.
 * - `no_reply`: the model never replied or called a tool.
 * - `after_reply`: the last frame was the model's reply — the turn is done and
 *   only the SDK stream failed to close.
 */
export type CursorStreamIdleKind = 'after_tool' | 'during_tool' | 'no_reply' | 'after_reply';

/** An idle trip that ended the turn early. Shared by the message and its matcher. */
const CURSOR_STREAM_IDLE_PHRASE: Record<Exclude<CursorStreamIdleKind, 'after_reply'>, string> = {
  after_tool: 'after a tool call',
  during_tool: 'during a tool call',
  no_reply: 'before it replied',
};

const CURSOR_STREAM_IDLE = new RegExp(
  `stopped responding (?:${Object.values(CURSOR_STREAM_IDLE_PHRASE).join('|')})`,
  'i',
);

/** Consecutive HTTP/2 drops to auto-resume before the thread parks. */
export const CURSOR_STREAM_CUTOFF_CONTINUE_LIMIT = 3;

export function looksLikeCursorStreamCutOff(text: string): boolean {
  return CURSOR_STREAM_CUTOFF.test(text.trim());
}

/**
 * The idle guard ended the turn early (any {@link CursorStreamIdleKind} except
 * `after_reply`). Not a user Stop. Resume once (not
 * {@link CURSOR_STREAM_CUTOFF_CONTINUE_LIMIT}).
 */
export function looksLikeCursorStreamIdle(text: string): boolean {
  return CURSOR_STREAM_IDLE.test(text.trim());
}

/** HTTP/2 cutoff or an early idle end — retryable, not a user Stop. */
export function looksLikeCursorStreamFailure(text: string): boolean {
  return looksLikeCursorStreamCutOff(text) || looksLikeCursorStreamIdle(text);
}

/** Non-null when this failure may auto-resume more than once. */
export function cursorStreamCutOffContinueLimit(detail: string): number | null {
  if (looksLikeCursorStreamCutOff(detail) || /connection stalled/i.test(detail)) {
    return CURSOR_STREAM_CUTOFF_CONTINUE_LIMIT;
  }
  return null;
}

/**
 * Next resume count for this thread, or null when the failure should park.
 * Stream cutoffs allow {@link CURSOR_STREAM_CUTOFF_CONTINUE_LIMIT}; other crashes allow one.
 */
export function nextCrashContinueCount(detail: string, used: number): number | null {
  const limit = cursorStreamCutOffContinueLimit(detail) ?? 1;
  if (used >= limit) return null;
  return used + 1;
}

/**
 * Crash-continue count after the orchestrator respawns an empty failed turn
 * in-turn (runner crash, stream failure, missing session, OOM). For Cursor that
 * respawn is the early end's one resume, so if it fails too the crash-continue
 * parks instead of resuming a second time. Null: other agents keep their count.
 */
export function crashContinueCountAfterRespawn(agent: string, used: number): number | null {
  return agent === 'cursor' ? used + 1 : null;
}

/** Catalog id `grok-4.7` → `Grok 4.7`. Auto/default omitted. */
export function cursorModelDisplayName(model?: string | null): string {
  const raw = (model ?? '').trim();
  if (!raw || /^(auto|default)$/i.test(raw)) return '';
  if (/^grok-/i.test(raw)) return raw.replace(/^grok-/i, 'Grok ');
  return raw;
}

/** Failure text for an idle trip that ended the turn early; null for `after_reply`. */
export function formatCursorStreamIdleError(
  kind: CursorStreamIdleKind,
  model?: string | null,
): string | null {
  if (kind === 'after_reply') return null;
  const label = cursorModelDisplayName(model);
  return `Cursor stopped responding ${CURSOR_STREAM_IDLE_PHRASE[kind]}${label ? ` (${label})` : ''}`;
}

/** What the Cursor stream did last, for classifying an idle trip. */
export type CursorStreamToolProgress = {
  completedTool: boolean;
  assistantAfterTool: boolean;
  /** Last top-level frame: the model's text, a tool starting, or a tool finishing. */
  last: 'reply' | 'tool_running' | 'tool_done' | null;
  /** Finished top-level tool ids, so a late duplicate start does not reopen one. */
  doneToolIds: Set<string>;
};

export function createCursorStreamToolProgress(): CursorStreamToolProgress {
  return { completedTool: false, assistantAfterTool: false, last: null, doneToolIds: new Set() };
}

/**
 * Track Sideboard agent events from `run.stream()` / `onDelta`.
 * Nested Task stdout (`parentId`) does not count as the parent model continuing.
 */
export function noteCursorAgentEvent(
  state: CursorStreamToolProgress,
  event: { type?: string; id?: string; partial?: boolean; data?: unknown; parentId?: string },
): void {
  if (event.type === 'tool_result' && event.partial !== true) {
    state.completedTool = true;
    state.assistantAfterTool = false;
    if (!event.parentId) {
      state.last = 'tool_done';
      if (event.id) state.doneToolIds.add(event.id);
    }
    return;
  }
  if (event.type === 'tool_use' && !event.parentId) {
    if (!event.id || !state.doneToolIds.has(event.id)) state.last = 'tool_running';
    return;
  }
  if (event.type === 'stdout' && !event.parentId) {
    const text = typeof event.data === 'string' ? event.data.trim() : '';
    if (!text) return;
    state.last = 'reply';
    if (state.completedTool) state.assistantAfterTool = true;
  }
}

export function classifyCursorStreamIdle(state: CursorStreamToolProgress): CursorStreamIdleKind {
  // A running tool first: r1 finished and r2 still running is `during_tool`.
  if (state.last === 'tool_running') return 'during_tool';
  if (state.completedTool && !state.assistantAfterTool) return 'after_tool';
  if (state.last === 'reply') return 'after_reply';
  return 'no_reply';
}
