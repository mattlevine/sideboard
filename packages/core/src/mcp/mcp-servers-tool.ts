import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { projectNameForRepoPath } from '../store/env-vars.js';
import { listMcpServers, mcpServerAllowedFor } from '../store/mcp-servers.js';
import { listWorkspaces } from '../store/workspaces.js';
import { mcpJson } from './issue-list.js';
import { checkRepoPath } from './repo-path.js';

/**
 * Read-only view of Settings → Connectors → MCP servers for the orchestration
 * profile. Names, scope, enabled, the last Test result, and a remote server's
 * OAuth sign-in state. Never a value, token, command line, or URL (either may
 * carry a token).
 */
export function registerMcpServersTool(server: McpServer): void {
  server.tool(
    'list_mcp_servers',
    'MCP servers registered in Settings → Connectors: name, transport, scope, enabled, last Test, and OAuth sign-in (remote). Workspace agents get those scoped to All projects or their project (remote ones through Sideboard\'s proxy); orchestrators do not. needs-sign-in means a person must Connect again. No secrets.',
    {
      repoPath: z
        .string()
        .optional()
        .describe('Project path; adds reaches per server.'),
    },
    async ({ repoPath }) => {
      try {
        let root: string | undefined;
        if (repoPath?.trim()) {
          const checked = await checkRepoPath(repoPath, { registered: true });
          if (!checked.ok) return checked.result;
          root = checked.root;
        }
        const workspaces = listWorkspaces();
        const servers = listMcpServers().map((s) => ({
          name: s.name,
          transport: s.transport,
          enabled: s.enabled,
          scope:
            s.scope.kind === 'all'
              ? 'All projects'
              : { project: projectNameForRepoPath(s.scope.repo, workspaces), repoPath: s.scope.repo },
          status: s.status
            ? {
                state: s.status.state,
                ...(s.status.tools != null ? { tools: s.status.tools } : {}),
                at: s.status.at,
              }
            : 'not tested',
          ...(s.transport === 'http'
            ? {
                signIn: s.oauth
                  ? {
                      state: s.oauth.state === 'connected' ? 'connected' : 'needs-sign-in',
                      ...(s.oauth.expiresAt ? { expiresAt: s.oauth.expiresAt } : {}),
                    }
                  : 'none',
              }
            : {}),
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
