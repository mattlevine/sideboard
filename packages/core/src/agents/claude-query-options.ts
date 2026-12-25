import { AGENT_RPC_CLAUDE_SDK_SERVER } from '../agent-rpc/protocol.js';
import type { ClaudeTurnRequest } from './claude-turn-request.js';

/**
 * `mcpServers` for the SDK query: every passed entry (user, registered), then
 * Sideboard's own SDK server last, so no passed entry can replace it.
 */
export function withSideboardSdkServer(
  passed: Record<string, unknown> | undefined,
  sideboardServer: unknown,
): Record<string, unknown> {
  return { ...(passed ?? {}), [AGENT_RPC_CLAUDE_SDK_SERVER]: sideboardServer };
}

/**
 * Options passed to `query()` from `@anthropic-ai/claude-agent-sdk`.
 *
 * The SDK does not read a top-level `appendSystemPrompt`. Appended text has to
 * live on `systemPrompt: { type: 'preset', preset: 'claude_code', append }`,
 * and omitting `systemPrompt` makes `query()` send an empty system prompt
 * (no Claude Code prompt, no CLAUDE.md). `settingSources: []` also drops
 * CLAUDE.md and user settings; `--strict-mcp-config` is `strictMcpConfig`.
 * Chrome is a boolean CLI flag (`extraArgs.chrome = null`), not `options.chrome`.
 */
export function buildClaudeSdkQueryOptions(
  req: Pick<
    ClaudeTurnRequest,
    | 'cwd'
    | 'claudePath'
    | 'permissionMode'
    | 'allowedTools'
    | 'sessionId'
    | 'model'
    | 'systemPrompt'
    | 'effort'
    | 'chrome'
    | 'mcpConfigFile'
    | 'settings'
  >,
  mcpServers: Record<string, unknown>,
  abortController: AbortController,
): Record<string, unknown> {
  const options: Record<string, unknown> = {
    cwd: req.cwd,
    pathToClaudeCodeExecutable: req.claudePath,
    permissionMode: req.permissionMode,
    ...(req.permissionMode === 'bypassPermissions'
      ? { allowDangerouslySkipPermissions: true }
      : {}),
    allowedTools: req.allowedTools,
    mcpServers,
    includePartialMessages: true,
    strictMcpConfig: true,
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      ...(req.systemPrompt ? { append: req.systemPrompt } : {}),
    },
    abortController,
  };
  if (req.sessionId) options.resume = req.sessionId;
  if (req.model) options.model = req.model;
  if (req.effort) options.effort = req.effort;
  const extraArgs: Record<string, string | null> = {};
  if (req.chrome) extraArgs.chrome = null;
  // A second `--mcp-config` (by path) next to the SDK's own; the CLI merges both.
  if (req.mcpConfigFile) extraArgs['mcp-config'] = req.mcpConfigFile;
  // The flag, as a `claude -p` turn passes it, so the rules apply the same way.
  if (req.settings) extraArgs.settings = req.settings;
  if (Object.keys(extraArgs).length > 0) options.extraArgs = extraArgs;
  return options;
}
