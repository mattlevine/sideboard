import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PILOT_TOOL_DESCRIPTIONS } from '../agent-rpc/pilot-tools.js';
import {
  COMPUTER_USE_ACTIONS,
  COMPUTER_USE_ZOD,
  macosComputerUseRunner,
  performComputerUse,
} from '../computer-use/computer-use.js';
import { computerUseEnabled } from '../store/app-settings.js';
import { mcpJson } from './issue-list.js';

/**
 * Worktree MCP `computer_use`. Omitted when Agent RPC owns the pilot tools.
 * Same description and parameter text as the Agent RPC tool.
 */
export function registerComputerUseTool(server: McpServer, catalog: Set<string>): void {
  if (!catalog.has('computer_use')) return;
  server.tool(
    'computer_use',
    PILOT_TOOL_DESCRIPTIONS.computer_use,
    {
      action: z.enum(COMPUTER_USE_ACTIONS),
      text: z.string().optional(),
      key: z.string().optional(),
      ...COMPUTER_USE_ZOD,
    },
    async (args) => {
      const result = await performComputerUse({
        enabled: computerUseEnabled(),
        cwd: process.cwd(),
        input: args,
        runner: macosComputerUseRunner,
      });
      return mcpJson(result);
    },
  );
}
