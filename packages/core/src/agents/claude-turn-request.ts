import type { AgentRpcConnect } from '../agent-rpc/metadata.js';

export type ClaudeTurnRequest = {
  prompt: string;
  cwd: string;
  sessionId?: string | null;
  model?: string | null;
  effort?: string | null;
  permissionMode: string;
  systemPrompt?: string;
  claudePath: string;
  chrome?: boolean;
  mcpServers: Record<string, Record<string, unknown>>;
  /**
   * Extra `--mcp-config` file (registered servers, `${VAR}` references only).
   * Passed by path so its servers never ride the SDK's inline `--mcp-config <json>`.
   */
  mcpConfigFile?: string;
  allowedTools: string[];
  /** The repository's permission rules as `--settings` JSON (repo-permission-rules.ts). */
  settings?: string;
  agentRpc: AgentRpcConnect;
  isolateClaudeAiMcp?: boolean;
};
