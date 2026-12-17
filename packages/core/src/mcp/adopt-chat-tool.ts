import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AgentRpcClient } from '../agent-rpc/client.js';
import type { CloudAdoptResult } from '../cloud/cloud-adopt.js';

/**
 * `adopt_chat` (docs/system/self-hosted-cloud.md §17.3, S3b): an orchestrator
 * takes over a cloud workspace chat that an assistant started (or that nobody
 * owns), with a compare-and-set on the workspace host. The desktop's agent-RPC
 * method `cloud.adoptChat` holds the cloud client. A stale `expectedOwner` is
 * refused, and another Lead's chat is never taken.
 */
export function registerAdoptChatTool(server: McpServer, callerOrchestratorId: () => string | null | undefined): void {
  server.tool(
    'list_cloud_chats',
    'Cloud chats and their owners, for adopt_chat.',
    {},
    async () => {
      let client: AgentRpcClient;
      try {
        client = new AgentRpcClient();
      } catch {
        return { content: [{ type: 'text' as const, text: 'Sideboard desktop is not running; it holds the connection to your cloud host.' }], isError: true };
      }
      try {
        const result = (await client.call('cloud.chats', {})) as { ok: true; chats: unknown[] } | { ok: false; reason: string };
        return result.ok ? { content: [{ type: 'text' as const, text: JSON.stringify({ chats: result.chats }) }] } : { content: [{ type: 'text' as const, text: result.reason }], isError: true };
      } finally {
        client.close?.();
      }
    },
  );
  server.tool(
    'adopt_chat',
    'Take over a cloud chat. expectedOwner: its owner from list_cloud_chats.',
    {
      workspaceId: z.string(),
      chatId: z.string(),
      expectedOwner: z.string().nullable(),
    },
    async (args) => {
      const lead = callerOrchestratorId();
      if (!lead) return { content: [{ type: 'text' as const, text: 'Only an orchestrator chat can adopt a cloud chat.' }], isError: true };
      let client: AgentRpcClient;
      try {
        client = new AgentRpcClient();
      } catch {
        return { content: [{ type: 'text' as const, text: 'Sideboard desktop is not running; it holds the connection to your cloud host.' }], isError: true };
      }
      try {
        const result = (await client.call('cloud.adoptChat', { ...args, lead })) as CloudAdoptResult;
        return result.ok
          ? { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, owner: result.owner }) }] }
          : { content: [{ type: 'text' as const, text: `Not adopted: ${result.reason}` }], isError: true };
      } finally {
        client.close?.();
      }
    },
  );
}
