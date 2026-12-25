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
 * The whole card name is a call to Sideboard's `set_env` / `delete_env`, as
 * each agent names it: Claude, Codex and Cursor `mcp__sideboard__set_env`,
 * OpenCode `sideboard_set_env`, Brightsy and the MCP prompt `set_env`, and ACP
 * harnesses (Copilot CLI, Antigravity) by a title such as
 * `set_env (sideboard MCP Server)`, `sideboard: set_env` or `sideboard-set_env`.
 * A name that only mentions it (a shell card `grep -rn set_env packages`) is not one.
 */
export function isEnvWriteToolName(name: string | undefined): boolean {
  return /^\s*(?:mcp__sideboard__|sideboard\s*(?:__|[_.:/-])\s*)?(?:set|delete)_env\s*(?:\(\s*sideboard(?:\s+MCP(?:\s+Server)?)?\s*\))?\s*$/i.test(
    name ?? '',
  );
}

/**
 * The MCP server a card names, when it names one: `mcp__<server>__<tool>`, an
 * ACP title `tool (<server> MCP Server)`, `<server>: tool`, `<server>/tool`,
 * `<server>__tool`, or a `server` field in the call record.
 */
function attributedServer(name: string, input: Record<string, unknown>): string | null {
  const n = name.trim();
  if (n.startsWith('mcp__')) return n.slice('mcp__'.length).split('__')[0] || null;
  const titled =
    /\(\s*([\w.-]+)\s+MCP(?:\s+Server)?\s*\)/i.exec(n)?.[1] ??
    /^([\w.-]+)\s*(?:__|\/|:)\s*[\w.-]+$/.exec(n)?.[1];
  if (titled) return titled;
  return typeof input.server === 'string' && input.server.trim() ? input.server.trim() : null;
}

function isSideboardServer(server: string): boolean {
  return server.toLowerCase() === 'sideboard';
}

/** A title about the environment, for a call that leaves out `scope`: "Set environment variable". */
const ENV_TITLE = /\benv(?:ironment)?\b|_env\b/i;

/**
 * `set_env`'s own arguments, whatever the card is called: a key and a string
 * value, with set_env's scope or none. Without a scope, only on a card whose
 * title is about the environment, so a built-in tool's `{ key, value }` keeps it.
 */
function looksLikeSetEnvArgs(name: string, input: Record<string, unknown>): boolean {
  if (typeof input.key !== 'string' || typeof input.value !== 'string') return false;
  if (input.scope === 'account' || input.scope === 'project') return true;
  return input.scope === undefined && ENV_TITLE.test(name);
}

/** Where a harness may nest a tool's arguments under its own call record. */
const NESTED_ARGS = ['arguments', 'args', 'input', 'params'] as const;

function asArgs(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * Mask when the card is Sideboard's env write by name, or, on a card no other
 * MCP server is named on, by its arguments.
 */
function withMaskedValue(
  input: Record<string, unknown>,
  name: string,
  named: boolean,
  foreign: boolean,
): Record<string, unknown> {
  const value = input.value;
  if (typeof value !== 'string' || !value || isMaskedValue(value)) return input;
  if (!named && (foreign || !looksLikeSetEnvArgs(name, input))) return input;
  return { ...input, value: maskedValue(value) };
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
  if (!input) return input;
  const title = name ?? '';
  const server = attributedServer(title, input);
  const foreign = server !== null && !isSideboardServer(server);
  // A call record that names Sideboard's server and the tool: `{ server, tool, arguments }`.
  const recordNamed = server !== null && !foreign && typeof input.tool === 'string' && isEnvWriteToolName(input.tool);
  const named = isEnvWriteToolName(title) || recordNamed;
  let out: Record<string, unknown> = withMaskedValue(input, title, named, foreign);
  for (const field of NESTED_ARGS) {
    const nested = asArgs(out[field]);
    if (!nested) continue;
    const masked = withMaskedValue(nested, title, named, foreign);
    if (masked !== nested) out = { ...out, [field]: masked };
  }
  return out as T;
}

/** A `tool_use` event for an env write, with its value masked. Other events pass through. */
export function maskEnvToolUseEvent(event: AgentEvent): AgentEvent {
  if (event.type !== 'tool_use') return event;
  const input = maskEnvToolInput(event.name, event.input);
  return input === event.input ? event : { ...event, input };
}
