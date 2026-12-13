import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { registeredRepoRoot } from '../store/env-scope.js';
import { listMcpServers, mcpServerAllowedFor } from '../store/mcp-servers.js';
import { listWorkspaces } from '../store/workspaces.js';
import { mcpJson } from './issue-list.js';

/**
 * Read-only view of Settings → Connectors → MCP servers for the orchestration
 * profile. Names, scope, enabled, and the last Test result. Never a value,
 * command line, or URL (either may carry a token).
 */
export function registerMcpServersTool(server: McpServer): void {
  server.tool(
    'list_mcp_servers',
    'MCP servers registered in Settings → Connectors: name, transport, scope, enabled, last Test. Workspace agents get those scoped to All projects or their project; orchestrators do not. No secrets.',
    {
      repoPath: z
        .string()
        .optional()
        .describe('Project path; adds reaches per server.'),
    },
    async ({ repoPath }) => {
      try {
        const workspaces = listWorkspaces();
        const nameFor = (path: string) =>
          workspaces.find((w) => w.path.replace(/\/+$/, '') === path)?.name ?? null;
        const root = repoPath?.trim() ? registeredRepoRoot(repoPath.trim(), workspaces) : undefined;
        const servers = listMcpServers().map((s) => ({
          name: s.name,
          transport: s.transport,
          enabled: s.enabled,
          scope:
            s.scope.kind === 'all'
              ? 'All projects'
              : { project: nameFor(s.scope.repo), repoPath: s.scope.repo },
          status: s.status
            ? {
                state: s.status.state,
                ...(s.status.tools != null ? { tools: s.status.tools } : {}),
                at: s.status.at,
              }
            : 'not tested',
          ...(root !== undefined ? { reaches: mcpServerAllowedFor(s, root) } : {}),
        }));
        return mcpJson({
          servers,
          ...(servers.length === 0
            ? { hint: 'None registered. A person adds them in Settings → Connectors → MCP servers.' }
            : {}),
        });
      } catch (err) {
        return mcpJson({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );
}
