/**
 * `Thread.externalHost`: set on an orchestrator that a chat in another app
 * (Claude, Codex) runs (`run_as_orchestrator`, mcp/outside-orchestrator.ts).
 * Sideboard never runs a turn on it: its queue holds wakes and messages until
 * that chat calls a Sideboard tool.
 */
export interface ExternalOrchestratorHost {
  /** Shown as "run from <label>" in the org chart and fleet card. */
  label: string;
  /** MCP clientInfo.name of the app that took it on. */
  client?: string;
  /**
   * The app's own id for that chat when it gives one (Claude Code:
   * CLAUDE_CODE_SESSION_ID — the same after --resume, new for a fork).
   * Null when the app does not say which chat is calling (Codex).
   */
  sessionKey?: string | null;
  /** Sideboard MCP server process serving that chat last; a live pid holds the claim. */
  pid?: number | null;
  claimedAt: string;
  lastSeenAt: string;
}
