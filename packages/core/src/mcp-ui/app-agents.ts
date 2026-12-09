/**
 * Which agents can show MCP App (`ui://`) cards, and how each one names an
 * MCP tool call in the transcript. Node-free: the desktop renderer imports
 * this through `@sideboard/mcp-app-agents`.
 *
 * - Claude, Codex, Cursor: `mcp__<server>__<tool>`. Claude sanitizes the
 *   server key; Codex keeps it; Cursor uses its provider id, which may carry a
 *   prefix for servers it loads from `mcp.json` itself.
 * - OpenCode: `<server>_<tool>`, both sanitized.
 * - ACP harnesses (Gemini CLI, Copilot CLI, Antigravity): only the tool
 *   call's title, so matching is best effort (`server__tool`, `server/tool`,
 *   `server: tool`, `tool (server MCP Server)`).
 * - Brightsy runs hosted and loads no local MCP servers.
 */

export type McpAppAgent = 'claude' | 'codex' | 'cursor' | 'opencode' | 'acp';

const APP_AGENTS: ReadonlySet<string> = new Set(['claude', 'codex', 'cursor', 'opencode', 'acp']);

export function mcpAppsAgent(agent: string | null | undefined): McpAppAgent | null {
  return agent && APP_AGENTS.has(agent) ? (agent as McpAppAgent) : null;
}

/** Claude / OpenCode / Cursor server-id sanitizing. */
export function sanitizeMcpName(name: string): string {
  return name.trim().replace(/[^A-Za-z0-9_-]/g, '_');
}

/** Sideboard's own tools (MCP, Cursor custom tools, OpenCode plugin tools) never carry a card. */
const SIDEBOARD_NATIVE_TOOLS = new Set([
  'present_artifact',
  'present_plan',
  'present_schema',
  'present_files',
  'wait_for_job',
  'wait_for_turn',
  'stop_job',
  'computer_use',
  'ask_user',
]);

/** OpenCode built-ins that contain `_` (the rest have none and never match `<server>_<tool>`). */
const OPENCODE_BUILTINS = new Set(['apply_patch', 'lsp_diagnostics', 'lsp_hover', 'todo_write', 'todo_read']);

/** Sideboard's injected servers: `sideboard`, the Claude SDK's `sideboard_rpc`, Brightsy, Cursor custom tools. */
function isSideboardServer(server: string): boolean {
  const s = server.toLowerCase();
  return (
    s === 'sideboard' ||
    s.startsWith('sideboard_') ||
    s.startsWith('brightsy') ||
    s === 'custom-user-tools'
  );
}

/** ACP titles that name a server next to a tool. */
const ACP_TITLE_SHAPE = /__|\/|:\s*\S|\([^)]*mcp[^)]*\)/i;

/**
 * Cheap, config-free check: could this finished tool part be an MCP App?
 * The host makes the real decision (a configured server with a `ui://` tool).
 */
export function isMcpAppCandidateName(agent: string | null | undefined, name: string | undefined): boolean {
  const kind = mcpAppsAgent(agent);
  const n = (name ?? '').trim();
  if (!kind || !n) return false;
  if (n.startsWith('mcp__')) {
    const server = n.slice('mcp__'.length).split('__')[0] ?? '';
    return Boolean(server) && !isSideboardServer(server);
  }
  if (kind === 'opencode') {
    if (!n.includes('_') || OPENCODE_BUILTINS.has(n) || SIDEBOARD_NATIVE_TOOLS.has(n)) return false;
    return !isSideboardServer(n.split('_')[0] ?? '');
  }
  if (kind === 'acp') return n.length <= 300 && ACP_TITLE_SHAPE.test(n) && !/\bsideboard\b/i.test(n);
  return false;
}

export type AgentMcpToolMatch = {
  /** Config key of the server. */
  server: string;
  /** Tool name as the agent wrote it (may be sanitized). */
  tool: string;
  /** ACP: `tool` was read from a free-text title. */
  fuzzy?: boolean;
};

function byLongest(names: readonly string[]): string[] {
  return [...names].filter((s) => s.trim()).sort((a, b) => b.length - a.length);
}

function matchPrefixed(
  name: string,
  serverNames: readonly string[],
  cursor: boolean,
): AgentMcpToolMatch | null {
  if (!name.startsWith('mcp__')) return null;
  const rest = name.slice('mcp__'.length);
  for (const server of byLongest(serverNames)) {
    for (const id of new Set([server, sanitizeMcpName(server)])) {
      if (rest.startsWith(`${id}__`)) {
        const tool = rest.slice(id.length + 2).trim();
        if (tool) return { server, tool };
      }
    }
  }
  if (!cursor) return null;
  // Cursor's provider id for an ambient `mcp.json` server may carry a scope
  // prefix (`user-<name>`, `project-0-<repo>-<name>`).
  const split = rest.indexOf('__');
  if (split <= 0) return null;
  const provider = rest.slice(0, split).toLowerCase();
  const tool = rest.slice(split + 2).trim();
  if (!tool) return null;
  for (const server of byLongest(serverNames)) {
    const id = sanitizeMcpName(server).toLowerCase();
    if (provider === id || provider.endsWith(`-${id}`)) return { server, tool };
  }
  return null;
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchAcpTitle(title: string, serverNames: readonly string[]): AgentMcpToolMatch | null {
  for (const server of byLongest(serverNames)) {
    for (const id of new Set([server, sanitizeMcpName(server)])) {
      const s = escapeRe(id);
      const after = new RegExp(`(?:^|[\\s\`'"(])${s}\\s*(?:__|/|:)\\s*([A-Za-z0-9_.-]+)`, 'i').exec(title);
      if (after?.[1]) return { server, tool: after[1], fuzzy: true };
      const before = new RegExp(`([A-Za-z0-9_.-]+)\\s*\\(\\s*${s}(?:\\s+MCP(?:\\s+Server)?)?\\s*\\)`, 'i').exec(title);
      if (before?.[1]) return { server, tool: before[1], fuzzy: true };
    }
  }
  return null;
}

/** Map a transcript tool name to a configured server + tool for that agent. */
export function matchAgentMcpTool(
  agent: McpAppAgent,
  toolName: string,
  serverNames: readonly string[],
): AgentMcpToolMatch | null {
  const name = toolName.trim();
  if (!name) return null;
  const prefixed = matchPrefixed(name, serverNames, agent === 'cursor');
  if (prefixed || agent === 'claude' || agent === 'codex' || agent === 'cursor') return prefixed;
  if (agent === 'opencode') {
    for (const server of byLongest(serverNames)) {
      const id = `${sanitizeMcpName(server)}_`;
      if (name.startsWith(id) && name.length > id.length) {
        return { server, tool: name.slice(id.length) };
      }
    }
    return null;
  }
  return matchAcpTitle(name, serverNames);
}

/** The server's real tool for a match: exact, then sanitized, preferring one with a card. */
export function pickMatchedTool<T extends { name: string; resourceUri?: string | null }>(
  match: AgentMcpToolMatch,
  tools: readonly T[],
): T | undefined {
  const exact = tools.find((tool) => tool.name === match.tool);
  if (exact) return exact;
  const sanitized = tools.filter((tool) => sanitizeMcpName(tool.name) === match.tool);
  if (sanitized.length > 0) return sanitized.find((tool) => tool.resourceUri) ?? sanitized[0];
  if (!match.fuzzy) return undefined;
  const lower = match.tool.toLowerCase();
  return tools.find((tool) => tool.resourceUri && tool.name.toLowerCase() === lower);
}
