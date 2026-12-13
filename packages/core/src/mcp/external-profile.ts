import type { RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AGENT_GIT_ACTIONS } from '../git/agent-git-actions.js';
import {
  EXTERNAL_BLOCKED_GIT_ACTIONS,
  EXTERNAL_CARD_MCP_TOOLS,
  EXTERNAL_MCP_TOOLS,
  EXTERNAL_ORCHESTRATOR_MCP_TOOLS,
} from './profile.js';

export type ExternalToolGates = {
  /** Show or hide the plan / note tools (this outside chat runs an orchestrator). */
  setOrchestrator(on: boolean): void;
  /** Show or hide the MCP App card tools (the connected app renders cards). */
  setCards(on: boolean): void;
};

/**
 * ask_git for an outside app: no merge (that ships to everyone, so the person
 * merges in Sideboard). Sideboard's own turns keep the description and schema
 * registered in server.ts; only this profile swaps them.
 */
export const EXTERNAL_ASK_GIT_DESCRIPTION =
  'Have a workspace\'s agent press one of Sideboard\'s git buttons: commit & push, open a draft PR (create-draft) or one on the web (create-web), resolve conflicts, or mark ready for review. It steers that agent; nothing runs in this app. Then wait_for_turn on the same ref (call again while stillRunning). Use ready-for-review only when the person asked. Merging is the person\'s call, in Sideboard.';

const externalAskGitParams = {
  ref: z.string().describe('Chat id of the workspace agent (from list_chats, list_board, or create_workspace)'),
  action: z.enum(AGENT_GIT_ACTIONS).exclude([...EXTERNAL_BLOCKED_GIT_ACTIONS]).describe('The git button to press'),
};

/**
 * Narrow a fully registered server to the external profile: remove every tool
 * outside the external lists and hide the gated ones until their condition
 * holds. Enabling a gated tool later sends `notifications/tools/list_changed`
 * (debounced in `wrap-mcp-tools.ts`, so a gate flip is one notification).
 */
export function applyExternalProfile(tools: ReadonlyMap<string, RegisteredTool>): ExternalToolGates {
  const keep = new Set<string>([
    ...EXTERNAL_MCP_TOOLS,
    ...EXTERNAL_ORCHESTRATOR_MCP_TOOLS,
    ...EXTERNAL_CARD_MCP_TOOLS,
  ]);
  for (const [name, tool] of tools) {
    if (!keep.has(name)) tool.remove();
  }
  tools.get('ask_git')?.update({ description: EXTERNAL_ASK_GIT_DESCRIPTION, paramsSchema: externalAskGitParams });
  const gate = (names: readonly string[]) => (on: boolean) => {
    for (const name of names) {
      const tool = tools.get(name);
      if (tool && tool.enabled !== on) tool.update({ enabled: on });
    }
  };
  const gates = {
    setOrchestrator: gate(EXTERNAL_ORCHESTRATOR_MCP_TOOLS),
    setCards: gate(EXTERNAL_CARD_MCP_TOOLS),
  };
  gates.setOrchestrator(false);
  gates.setCards(false);
  return gates;
}
