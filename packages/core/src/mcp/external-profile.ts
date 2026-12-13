import type { RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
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
