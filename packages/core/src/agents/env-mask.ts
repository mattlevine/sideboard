/**
 * Sideboard's `set_env` writes a value that later agent processes read, and
 * values are often keys. Nothing Sideboard shows or stores — the approval, the
 * tool card, the transcript, the phone — holds the value: only this mask.
 */
import type { AgentEvent } from '../types/thread.js';

/** A value's length, and its last four characters when that leaves most of it hidden. */
export function maskedValue(value: string): string {
  const size = `${value.length} character${value.length === 1 ? '' : 's'}`;
  return value.length >= 16 ? `(${size}, ending ${value.slice(-4)})` : `(${size})`;
}

/** Already masked: a second pass would report the mask's own length. */
function isMaskedValue(value: string): boolean {
  return /^\(\d+ characters?(, ending [\s\S]{4})?\)$/.test(value);
}

/**
 * Sideboard's env write tools, as each agent names them: Claude, Codex and
 * Cursor `mcp__sideboard__set_env`, OpenCode `sideboard_set_env`, Brightsy and
 * the MCP prompt `set_env`.
 */
export function isEnvWriteToolName(name: string | undefined): boolean {
  return /(?:^|[_.:/])(?:set|delete)_env$/i.test(name ?? '');
}

/** Claude's name for the injected server's tools. Its handler asks; Claude must not ask again. */
export function isSideboardEnvWriteTool(toolName: string): boolean {
  return /^mcp__sideboard__(?:set|delete)_env$/.test(toolName);
}

/** The tool input with `value` masked, or the same object when there is nothing to mask. */
export function maskEnvToolInput<T extends Record<string, unknown> | undefined>(
  name: string | undefined,
  input: T,
): T {
  if (!input || !isEnvWriteToolName(name)) return input;
  const value = input.value;
  if (typeof value !== 'string' || !value || isMaskedValue(value)) return input;
  return { ...input, value: maskedValue(value) };
}

/** A `tool_use` event for an env write, with its value masked. Other events pass through. */
export function maskEnvToolUseEvent(event: AgentEvent): AgentEvent {
  if (event.type !== 'tool_use') return event;
  const input = maskEnvToolInput(event.name, event.input);
  return input === event.input ? event : { ...event, input };
}
