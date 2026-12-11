/**
 * Clip every Sideboard MCP tool result before it is returned to Claude / Cursor /
 * Codex / OpenCode. One wrap at registration — tools do not opt out.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { cursorToolErrorText } from '../agents/cursor-tool-guard.js';
import { clipMcpToolResult } from '../agents/tool-result-clip.js';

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

function wrapToolCallback(fn: ToolFn, cwd: () => string | undefined, append?: AppendToResults): ToolFn {
  return async (...args: unknown[]) => {
    try {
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

function wrapRegistrar<T extends ToolFn>(orig: T, cwd: () => string | undefined, append?: AppendToResults): T {
  return ((...args: unknown[]) => {
    const last = args.length - 1;
    if (typeof args[last] === 'function') {
      args[last] = wrapToolCallback(args[last] as ToolFn, cwd, append);
    }
    return orig(...args);
  }) as T;
}

/** Patch `server.tool` (and `registerTool` when present) so results are clipped. */
export function wrapMcpToolResults(
  server: McpServer,
  cwd: () => string | undefined = () => process.cwd(),
  append?: AppendToResults,
): McpServer {
  const rec = server as McpServer & { tool: ToolFn; registerTool?: ToolFn };
  rec.tool = wrapRegistrar(rec.tool.bind(server), cwd, append);
  if (typeof rec.registerTool === 'function') {
    rec.registerTool = wrapRegistrar(rec.registerTool.bind(server), cwd, append);
  }
  return server;
}

export function createClippedMcpServer(append?: AppendToResults): McpServer {
  return wrapMcpToolResults(
    new McpServer({
      name: 'sideboard',
      version: '0.1.0',
    }),
    undefined,
    append,
  );
}
