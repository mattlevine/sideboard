import type { MessagePart } from '@sideboard-ai/core';
import { isMcpAppCandidateName } from '@sideboard/mcp-app-agents';

type ThinkingPart = Extract<MessagePart, { type: 'thinking' }>;
type ToolPart = Extract<MessagePart, { type: 'tool' }>;
type TextPart = Extract<MessagePart, { type: 'text' }>;
export type TracePart = ThinkingPart | ToolPart;

export type TurnPhase =
  | { kind: 'trace'; parts: TracePart[] }
  | { kind: 'text'; text: string; parts: TextPart[] };

export function isHiddenChatTool(name: string | undefined): boolean {
  const n = name ?? '';
  return /present_plan$/i.test(n) || /ask_user|AskUserQuestion/i.test(n);
}

/**
 * A finished MCP tool that may carry an MCP App card for this agent (Claude,
 * Codex, Cursor, OpenCode, ACP). Main makes the real call (`mcpUi:lookup`).
 */
export function isVisibleMcpAppPart(
  part: MessagePart,
  agent: string | undefined,
): part is Extract<MessagePart, { type: 'tool' }> {
  return part.type === 'tool' && part.status !== 'running' && isMcpAppCandidateName(agent, part.name);
}

/** Keep MCP App iframes painted when the Worked/Thought accordion collapses. */
export function persistentTracePartIndexes(
  parts: readonly MessagePart[],
  agent: string | undefined,
): number[] {
  return parts.flatMap((part, i) => (isVisibleMcpAppPart(part, agent) ? [i] : []));
}

function classify(part: MessagePart): 'thinking' | 'text' | 'work' | 'skip' {
  const nested =
    'parentId' in part && typeof part.parentId === 'string' && Boolean(part.parentId.trim());
  if (part.type === 'thinking') return part.text.trim() ? 'thinking' : 'skip';
  // Nested tool-use stream text is not the parent answer (even if the parent
  // Task card was trimmed or has not arrived yet).
  if (part.type === 'text') return !nested && part.text.trim() ? 'text' : 'skip';
  if (part.type === 'tool') {
    if (isHiddenChatTool(part.name)) return 'skip';
    return 'work';
  }
  return 'skip';
}

/**
 * Group top-level parts into visible text vs a silent trace.
 * Thinking and tools with no agent text between them stay one block so
 * think → tool → think → tool does not become a stack of empty headers.
 */
export function splitTurnPhases(topParts: MessagePart[]): TurnPhase[] {
  const phases: TurnPhase[] = [];
  for (const part of topParts) {
    const kind = classify(part);
    if (kind === 'skip') continue;
    const last = phases[phases.length - 1];
    if (kind === 'text' && part.type === 'text') {
      if (last?.kind === 'text') {
        last.text += part.text;
        last.parts.push(part);
      } else {
        phases.push({ kind: 'text', text: part.text, parts: [part] });
      }
      continue;
    }
    if (part.type === 'thinking' || part.type === 'tool') {
      if (last?.kind === 'trace') last.parts.push(part);
      else phases.push({ kind: 'trace', parts: [part] });
    }
  }
  return phases.filter((p) => p.kind !== 'text' || p.text.trim());
}

/**
 * The "Worked for" time on a trace header. The turn's `durationMs` (the host's
 * clock from the turn's start to its end, also the footer's number) is the one
 * source when the turn has a single trace phase: part timestamps miss the model
 * time before the first tool and after the last, so their span disagreed with
 * the footer. Text between phases splits a turn; then each phase is timed by its
 * parts, and the last falls back to the turn's time when its parts carry none.
 */
export function traceDurationMs(
  parts: ReadonlyArray<object>,
  opts: { turnMs?: number | null; soleTrace: boolean; lastTrace: boolean },
): number | null {
  const turnMs = opts.turnMs != null && Number.isFinite(opts.turnMs) ? opts.turnMs : null;
  if (opts.soleTrace && turnMs != null) return turnMs;
  return phaseDurationMs(parts) ?? (opts.lastTrace ? turnMs : null);
}

export function phaseDurationMs(
  parts: ReadonlyArray<object>,
  opts?: { live?: boolean; now?: number },
): number | null {
  const timed = parts as Array<{ startedAt?: number; updatedAt?: number }>;
  const starts = timed
    .map((p) => p.startedAt)
    .filter((n): n is number => typeof n === 'number');
  if (!starts.length) return null;
  const start = Math.min(...starts);
  const now = opts?.now ?? Date.now();
  if (opts?.live) return Math.max(0, now - start);
  const ends = timed
    .map((p) => p.updatedAt)
    .filter((n): n is number => typeof n === 'number');
  const end = ends.length ? Math.max(...ends) : now;
  return Math.max(0, end - start);
}
