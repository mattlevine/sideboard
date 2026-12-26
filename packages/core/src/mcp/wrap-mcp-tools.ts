/**
 * Clip every Sideboard MCP tool result before it is returned to Claude / Cursor /
 * Codex / OpenCode. One wrap at registration — tools do not opt out.
 */
import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { cursorToolErrorText } from '../agents/cursor-tool-guard.js';
import { clipMcpToolResult } from '../agents/tool-result-clip.js';
import { sideboardMcpVersion } from './version.js';

type ToolFn = (...args: unknown[]) => unknown;

/**
 * Text appended to every tool result when it returns non-null. An orchestrator
 * run from another app gets its held wakes this way (mcp/outside-orchestrator.ts).
 */
export type AppendToResults = () => Promise<string | null>;

type ToolResult = { content?: Array<{ type?: string; text?: string }>; isError?: boolean };

async function withAppended(result: ToolResult, append?: AppendToResults): Promise<ToolResult> {
  if (!append) return result;
  let extra: string | null = null;
  try {
    extra = await append();
  } catch {
    extra = null;
  }
  if (!extra) return result;
  return { ...result, content: [...(result.content ?? []), { type: 'text', text: extra }] };
}

/** Why this call is refused before the tool runs, or null. */
export type RefuseCall = (tool: string, args: unknown) => string | null;

function wrapToolCallback(fn: ToolFn, cwd: () => string | undefined, append?: AppendToResults, refuse?: (args: unknown) => string | null): ToolFn {
  return async (...args: unknown[]) => {
    try {
      const refused = refuse?.(args[0]);
      if (refused) return { isError: true, content: [{ type: 'text', text: refused }] };
      const result = await fn(...args);
      return withAppended(clipMcpToolResult(result as ToolResult, cwd()), append);
    } catch (err) {
      // A throw used to kill the MCP stdio pipe (Cursor: Premature close).
      // Return it as a tool error so the model can try a smaller call.
      return withAppended(
        {
          isError: true,
          content: [{ type: 'text', text: cursorToolErrorText(err) }],
        },
        append,
      );
    }
  };
}

const registries = new WeakMap<McpServer, Map<string, RegisteredTool>>();

/** Every tool registered on a server built by {@link wrapMcpToolResults}, by name (profiles, annotations). */
export function registeredMcpTools(server: McpServer): ReadonlyMap<string, RegisteredTool> {
  return registries.get(server) ?? new Map();
}

function wrapRegistrar<T extends ToolFn>(
  orig: T,
  cwd: () => string | undefined,
  append: AppendToResults | undefined,
  registry: Map<string, RegisteredTool>,
  refuse?: RefuseCall,
): T {
  return ((...args: unknown[]) => {
    const last = args.length - 1;
    if (typeof args[last] === 'function') {
      const name = typeof args[0] === 'string' ? args[0] : '';
      args[last] = wrapToolCallback(args[last] as ToolFn, cwd, append, refuse && ((input) => refuse(name, input)));
    }
    const tool = orig(...args) as RegisteredTool;
    if (typeof args[0] === 'string') registry.set(args[0], tool);
    return tool;
  }) as T;
}

/** Patch `server.tool` (and `registerTool` when present) so results are clipped. */
export function wrapMcpToolResults(
  server: McpServer,
  cwd: () => string | undefined = () => process.cwd(),
  append?: AppendToResults,
  refuse?: RefuseCall,
): McpServer {
  const rec = server as McpServer & { tool: ToolFn; registerTool?: ToolFn };
  const registry = new Map<string, RegisteredTool>();
  registries.set(server, registry);
  rec.tool = wrapRegistrar(rec.tool.bind(server), cwd, append, registry, refuse);
  if (typeof rec.registerTool === 'function') {
    rec.registerTool = wrapRegistrar(rec.registerTool.bind(server), cwd, append, registry, refuse);
  }
  return server;
}

export function createClippedMcpServer(
  append?: AppendToResults,
  opts: { instructions?: string; refuse?: RefuseCall } = {},
): McpServer {
  return wrapMcpToolResults(
    new McpServer(
      { name: 'sideboard', version: sideboardMcpVersion() },
      {
        ...(opts.instructions ? { instructions: opts.instructions } : {}),
        // Gating several tools at once (external profile) sends one list_changed, not one per tool.
        debouncedNotificationMethods: ['notifications/tools/list_changed'],
      },
    ),
    undefined,
    append,
    opts.refuse,
  );
}
