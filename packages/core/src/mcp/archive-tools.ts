import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { formatFleetArchive, listFleetArchive } from '../archive/fleet-archive.js';
import type { Orchestrator } from '../orchestrator/orchestrator.js';
import { searchChats } from '../store/search-chats.js';
import { threadsSharingWorktree } from '../threads/chat-tabs.js';
import { mcpArchiveBlockedReason } from './archive-guard.js';
import { mcpJson } from './issue-list.js';
import { hiddenFromAgents } from '../cloud/cloud-led.js';
import { sideboardMcpProfile } from './profile.js';

/** Settings → History tools: list, search transcripts, archive, and restore. */
export function registerArchiveTools(server: McpServer, orch: Orchestrator): void {
  server.tool(
    'list_archive',
    'Archived workspaces and agents, newest first. Any agent id in a workspace row restores it. kind=agent also lists agents on archived workspaces.',
    {
      query: z
        .string()
        .optional()
        .describe('Matches title, branch, repo, agent, ticket, or PR'),
      kind: z
        .enum(['all', 'workspace', 'agent'])
        .optional()
        .describe('Default all'),
      limit: z
        .number()
        .int()
        .positive()
        .max(250)
        .optional()
        .describe('Default 40, max 250'),
    },
    async ({ query, kind, limit }) => {
      const view = listFleetArchive(orch.getThreads(true), { query, kind, limit });
      return { content: [{ type: 'text', text: formatFleetArchive(view) }] };
    },
  );

  server.tool(
    'search_chats',
    'Full-text search over messages and tool results in live and archived chats. Returns id, title, status, a snippet, and link.',
    {
      query: z.string().min(1),
      limit: z
        .number()
        .int()
        .positive()
        .max(50)
        .optional()
        .describe('Default 20, max 50'),
    },
    // A snippet is the chat's text: an agent gets none from one it may not read (§26.3).
    async ({ query, limit }) => mcpJson(searchChats(orch.getThreads(true).filter((t) => sideboardMcpProfile() === 'external' || !hiddenFromAgents(t.id)), { query, limit })),
  );

  server.tool(
    'archive_workspace',
    'Archive every live agent on a workspace and remove its worktree (cowboy keeps the project folder).',
    { ref: z.string().describe('Any chat id on the workspace') },
    async ({ ref }) => {
      const thread = orch.getThread(ref);
      if (!thread) {
        return { content: [{ type: 'text', text: `Chat not found: ${ref}` }], isError: true };
      }
      for (const chat of threadsSharingWorktree(thread.worktreePath)) {
        const blocked = mcpArchiveBlockedReason(chat);
        if (blocked) {
          return { content: [{ type: 'text', text: blocked }], isError: true };
        }
      }
      try {
        const archived = await orch.archiveWorkspace(ref);
        return mcpJson({
          worktreePath: thread.worktreePath,
          archived: archived.map((chat) => ({
            id: chat.id,
            title: chat.title,
            agent: chat.agent,
            status: chat.status,
            link: `sideboard://chat/${chat.id}`,
          })),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text', text: message }], isError: true };
      }
    },
  );

  server.tool(
    'archive_chat',
    'Archive one agent and stop its turn. The last agent on a worktree removes it; uncommitted files are snapshotted for restore, and a failed snapshot keeps the checkout.',
    { ref: z.string() },
    async ({ ref }) => {
      const t = orch.getThread(ref);
      if (!t) {
        return {
          content: [{ type: 'text', text: `Chat not found: ${ref}` }],
          isError: true,
        };
      }
      const blocked = mcpArchiveBlockedReason(t);
      if (blocked) {
        return {
          content: [{ type: 'text', text: blocked }],
          isError: true,
        };
      }
      const archived = await orch.archive(ref);
      return mcpJson({
        id: archived.id,
        status: archived.status,
      });
    },
  );

  server.tool(
    'restore_workspace',
    'Restore an archived workspace: its worktree and every archived agent on it.',
    { ref: z.string().describe('Any chat id on that workspace') },
    async ({ ref }) => {
      try {
        const restored = await orch.restoreWorkspace(ref);
        return mcpJson({
          worktreePath: restored[0]?.worktreePath ?? null,
          restored: restored.map((chat) => ({
            id: chat.id,
            title: chat.title,
            agent: chat.agent,
            status: chat.status,
            worktreePath: chat.worktreePath,
            link: `sideboard://chat/${chat.id}`,
          })),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text', text: message }], isError: true };
      }
    },
  );

  server.tool(
    'restore_chat',
    'Restore one archived agent, recreating its worktree if the folder is gone.',
    { ref: z.string() },
    async ({ ref }) => {
      try {
        const restored = await orch.restore(ref);
        return mcpJson({
          id: restored.id,
          status: restored.status,
          worktreePath: restored.worktreePath,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text', text: message }], isError: true };
      }
    },
  );
}
