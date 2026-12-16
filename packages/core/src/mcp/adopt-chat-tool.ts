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
    'Cloud workspace chats and who owns each: an assistant ("connector:<grant>"), a Lead ("mac:…"), the person ("phone:…", "desktop:…"), or null. Ids, owners and turn states only. Use it to pick expectedOwner for adopt_chat.',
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
    'Take over a cloud workspace chat (owner becomes this orchestrator). Pass the owner you last saw as expectedOwner: an assistant’s "connector:<grant>", or null for an unowned chat. Refused if it changed since, or if another Lead owns it.',
    {
      workspaceId: z.string().describe('Cloud workspace id (ws_…)'),
      chatId: z.string().describe('Chat id in that workspace'),
      expectedOwner: z.string().nullable().describe('The owner you last saw, or null'),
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
