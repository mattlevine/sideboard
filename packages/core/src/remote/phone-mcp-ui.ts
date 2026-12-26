import type { MessagePart } from '../types/thread.js';
import { isMcpAppCandidateName, mcpAppsAgent } from '../mcp-ui/app-agents.js';
import { getMcpUiHost } from '../mcp-ui/host.js';
import { MCP_UI_HTML_MAX, type McpUiView } from '../mcp-ui/meta.js';

/** A finished MCP tool (any agent with MCP Apps) the phone can ask the Mac to render. */
export type PhoneMcpAppRef = { id: string; tool: string };

const MAX_APPS = 4;

/** Same dirs desktop Claude turns pass the host, so lookups share its bindings. */
export function phoneMcpProjectDirs(thread: { repoPath: string; worktreePath: string }): string[] {
  return [thread.repoPath, thread.worktreePath];
}

export type PhoneKnownWithoutCard = (
  agent: string | undefined,
  tool: string,
  projectDirs: string[] | undefined,
) => boolean;

/** The host already listed this tool (for this agent and project) and it has no card. */
const hostKnowsNoCard: PhoneKnownWithoutCard = (agent, tool, projectDirs) => {
  const kind = mcpAppsAgent(agent);
  return kind ? getMcpUiHost().knownWithoutCard(kind, tool, projectDirs) : false;
};

/**
 * Up to four finished MCP tools per reply for the phone to look up. A
 * connector (claude.ai Scholar) puts every tool through the name check, so a
 * tool the host already knows has no card does not take one of the four.
 */
export function phoneMcpApps(
  agent: string | undefined,
  parts: MessagePart[] | undefined,
  projectDirs?: string[],
  knownWithoutCard: PhoneKnownWithoutCard = hostKnowsNoCard,
): PhoneMcpAppRef[] {
  if (!parts?.length) return [];
  const out: PhoneMcpAppRef[] = [];
  for (const part of parts) {
    if (part.type !== 'tool' || part.parentId || part.status === 'running') continue;
    if (!isMcpAppCandidateName(agent, part.name)) continue;
    if (knownWithoutCard(agent, part.name, projectDirs)) continue;
    out.push({ id: part.id, tool: part.name });
    if (out.length >= MAX_APPS) break;
  }
  return out;
}

/** Optional `apps` on a phone transcript row. */
export type PhoneMcpAppsField = { apps?: PhoneMcpAppRef[] };

export type PhoneMcpUiRequest =
  | { op: 'mcp-ui'; chatId: string; tool: string; callId: string; reqId: string }
  | {
      op: 'mcp-ui-call';
      chatId: string;
      reqId: string;
      server: string;
      tool: string;
      args: Record<string, unknown>;
    }
  | { op: 'mcp-ui-read'; chatId: string; reqId: string; server: string; uri: string }
  | { op: 'mcp-ui-context'; chatId: string; reqId: string; text: string }
  | { op: 'mcp-ui-message'; chatId: string; reqId: string; text: string };

export interface PhoneMcpUiView {
  server: string;
  tool: string;
  html: string;
  csp: string;
  uri: string;
  input: Record<string, unknown>;
  resultText: string;
  isError: boolean;
}

export type PhoneMcpUiReply =
  | { op: 'mcp-ui'; chatId: string; reqId: string; view: PhoneMcpUiView | null }
  | { op: 'mcp-ui-call'; chatId: string; reqId: string; result?: unknown; error?: string }
  | { op: 'mcp-ui-read'; chatId: string; reqId: string; result?: unknown; error?: string }
  | { op: 'mcp-ui-context'; chatId: string; reqId: string; result?: unknown; error?: string }
  | { op: 'mcp-ui-message'; chatId: string; reqId: string; result?: unknown; error?: string };

function controlText(value: object, key: string): string {
  const raw = (value as Record<string, unknown>)[key];
  return typeof raw === 'string' ? raw.trim() : '';
}

/** Parse a phone MCP App command. `invalid` when the op matches but the body does not. */
export function parsePhoneMcpUi(value: object, op: string, chatId: string): PhoneMcpUiRequest | 'invalid' {
  if (op === 'mcp-ui') {
    const tool = controlText(value, 'tool');
    const callId = controlText(value, 'callId');
    const reqId = controlText(value, 'reqId');
    if (!tool || tool.length > 300 || !callId || !reqId || reqId.length > 40) {
      return 'invalid';
    }
    return { op: 'mcp-ui', chatId, tool, callId, reqId };
  }
  if (op === 'mcp-ui-context' || op === 'mcp-ui-message') {
    const reqId = controlText(value, 'reqId');
    const text = controlText(value, 'text');
    if (!reqId || reqId.length > 40 || !text || text.length > 8_000) return 'invalid';
    return { op, chatId, reqId, text };
  }
  if (op !== 'mcp-ui-call' && op !== 'mcp-ui-read') return 'invalid';
  const reqId = controlText(value, 'reqId');
  const server = controlText(value, 'server');
  if (!reqId || reqId.length > 40 || !server || server.length > 120) return 'invalid';
  if (op === 'mcp-ui-read') {
    const uri = controlText(value, 'uri');
    if (!uri || uri.length > 500 || /\s/.test(uri) || /^(javascript|data):/i.test(uri)) {
      return 'invalid';
    }
    return { op, chatId, reqId, server, uri };
  }
  const tool = controlText(value, 'tool');
  const args = (value as { args?: unknown }).args;
  if (!tool || tool.length > 200 || !args || typeof args !== 'object' || Array.isArray(args)) {
    return 'invalid';
  }
  return { op, chatId, reqId, server, tool, args: args as Record<string, unknown> };
}

/**
 * The card the Mac sends for a phone lookup. Same HTML limit as the desktop
 * host: connector bundles (Scholar's is ~900K chars) are larger than an
 * image frame's text but well under what the relay already carries.
 */
export function phoneMcpUiView(
  view: McpUiView | null,
  payload: { input: Record<string, unknown>; resultText: string; isError: boolean } | null,
): PhoneMcpUiView | null {
  if (!view || view.html.length > MCP_UI_HTML_MAX) return null;
  return {
    server: view.server,
    tool: view.tool,
    html: view.html,
    csp: view.csp,
    uri: view.uri,
    input: payload?.input ?? {},
    resultText: payload?.resultText ?? '',
    isError: payload?.isError ?? false,
  };
}

export function phoneMcpToolPayload(
  parts: MessagePart[] | undefined,
  tool: string,
  callId: string,
): { input: Record<string, unknown>; resultText: string; isError: boolean } | null {
  if (!parts) return null;
  const part = parts.find(
    (row): row is Extract<MessagePart, { type: 'tool' }> =>
      row.type === 'tool' && row.id === callId && row.name === tool && !row.parentId,
  );
  if (!part) return null;
  return {
    input: part.input ?? {},
    resultText: part.result ?? '',
    isError: part.status === 'error',
  };
}

/** The app's call id can sit on an earlier agent message than the latest turn. */
export function phoneMcpToolPayloadFromMessages(
  messages: Array<{ role: string; parts?: MessagePart[] }>,
  tool: string,
  callId: string,
): { input: Record<string, unknown>; resultText: string; isError: boolean } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== 'agent') continue;
    const payload = phoneMcpToolPayload(message.parts, tool, callId);
    if (payload) return payload;
  }
  return null;
}
