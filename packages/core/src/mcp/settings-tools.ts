import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  GET_SETTINGS_DESCRIPTION,
  GET_SETUP_GUIDE_DESCRIPTION,
  getSettingsForAgent,
  requestSettingChangeForAgent,
  SET_SETTING_DESCRIPTION,
  setupGuideForAgent,
} from '../settings-control/agent-api.js';
import { SETTING_SECTIONS } from '../settings-control/registry.js';
import { mcpJson } from './issue-list.js';

export const SETTINGS_MCP_TOOLS = ['get_settings', 'set_setting', 'get_setup_guide'] as const;

/**
 * Orchestration profile: the Lead (and any orchestrator) reads settings,
 * proposes changes the person confirms on a card, and follows setup guides.
 * docs/system/safety.md "Settings the Lead changes". The logic lives in
 * `settings-control/agent-api.ts`, shared with Agent RPC.
 */
export function registerSettingsTools(
  server: McpServer,
  caller: () => { chatId: string | undefined; title: string | undefined },
): void {
  server.tool(
    'get_settings',
    GET_SETTINGS_DESCRIPTION,
    { section: z.enum(SETTING_SECTIONS).optional() },
    async ({ section }) => {
      const out = getSettingsForAgent({ section }, caller().chatId);
      return mcpJson(out, 'error' in out);
    },
  );

  server.tool(
    'set_setting',
    SET_SETTING_DESCRIPTION,
    {
      changes: z
        .array(
          z.object({
            key: z.string().describe('From get_settings'),
            value: z.union([z.string(), z.number(), z.boolean()]),
          }),
        )
        .min(1)
        .max(6),
      why: z.string().max(200).optional().describe('Shown on the card'),
    },
    async ({ changes, why }) => {
      const out = requestSettingChangeForAgent({ changes, why }, caller());
      return mcpJson(out, !out.ok);
    },
  );

  server.tool(
    'get_setup_guide',
    GET_SETUP_GUIDE_DESCRIPTION,
    { id: z.string().optional().describe('cloud-preview, ai-assistant, agents') },
    async ({ id }) => {
      const out = await setupGuideForAgent({ id });
      return mcpJson(out, 'error' in out);
    },
  );
}
