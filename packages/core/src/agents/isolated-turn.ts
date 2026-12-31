import { isConnectorRoute } from '../cloud/sprites/connectors.js';
import { codexUnattendedGitConfigArgs } from '../git/git-auth-mode.js';
import type { Thread } from '../types/thread.js';
import { claudeCliArgs } from './claude-args.js';
import { BASE_ALLOWED_TOOLS, CLAUDE_PRINT_BG_WAIT_CEILING_MS, mcpAllowToolsFromNames } from './claude-mcp.js';
import { codexExecArgs } from './codex-args.js';
import { toCodexUnattendedAppsArgs } from './orch-mcp-isolation.js';
import { dropCachedPrefixOnResume, flattenTurnInput, splitTurnInputForSystemPrompt, type AgentTurnInput, type IsolatedLaunch } from './turn-input.js';
import { permissionMode, type TurnCommand } from './types.js';

/**
 * A turn for a harness that runs as another user than this process
 * (docs/system/self-hosted-cloud.md §26.1). Same command lines, permission
 * mode and session resume as a local chat; nothing is looked up here: no user
 * or project MCP servers, no settings, no git, and never the Agent SDK.
 */

/** Linux caps one argument at 128 KiB (`MAX_ARG_STRLEN`); longer prompts go on stdin. */
export const ISOLATED_PROMPT_ARG_MAX_BYTES = 100_000;

const tooLong = (prompt: string) => Buffer.byteLength(prompt) > ISOLATED_PROMPT_ARG_MAX_BYTES;

export function isolatedClaudeTurn(thread: Thread, input: AgentTurnInput, launch: IsolatedLaunch): TurnCommand {
  const split = splitTurnInputForSystemPrompt(dropCachedPrefixOnResume(input, thread.sessionId));
  const { promptText } = split;
  const systemPrompt = [split.systemPrompt, launch.directive].filter(Boolean).join('\n\n') || undefined;
  const channel = launch.permissionChannel === true;
  const useStdin = !channel && tooLong(promptText);
  return {
    file: 'claude',
    args: claudeCliArgs({
      promptText,
      useStdin,
      channel,
      mode: permissionMode(thread).claude,
      systemPrompt,
      // Strict, as on the Mac: the repo's own .mcp.json servers are not loaded.
      mcpArgs: [...launch.mcpArgs, '--strict-mcp-config'],
      chrome: false,
      settings: launch.settings,
      allowedTools: [...BASE_ALLOWED_TOOLS, ...mcpAllowToolsFromNames(launch.mcpNames)],
      tools: launch.builtinTools,
      ...(launch.noWeb ? { disallowedTools: ['WebSearch', 'WebFetch'] } : {}),
      model: thread.model,
      effort: thread.effort ?? (thread.fast ? 'low' : 'high'),
      sessionId: thread.sessionId,
    }),
    cwd: thread.worktreePath,
    // Over the channel the prompt is sent as it is; claude-control.ts wraps it.
    ...(channel ? { stdin: promptText } : useStdin ? { stdin: `${promptText}\n` } : {}),
    env: {
      CLAUDE_CODE_FORWARD_SUBAGENT_TEXT: '1',
      CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(CLAUDE_PRINT_BG_WAIT_CEILING_MS),
    },
  };
}

export function isolatedCodexTurn(thread: Thread, input: AgentTurnInput, launch: IsolatedLaunch): TurnCommand {
  const prompt = flattenTurnInput(dropCachedPrefixOnResume(input, thread.sessionId));
  const useStdin = tooLong(prompt);
  const sandbox = permissionMode(thread).codexSandbox;
  const baseUrl = launch.env.OPENAI_BASE_URL;
  return {
    file: 'codex',
    args: codexExecArgs({
      cwd: thread.worktreePath,
      sandbox,
      // As on the Mac: network in workspace-write, and the git directory writable so the agent can commit.
      // No launch value goes on the command line, so no git config names are re-set here.
      gitArgs: codexUnattendedGitConfigArgs(sandbox, { writableRoots: launch.writableRoots }),
      model: thread.model?.trim() || undefined,
      effort: thread.effort?.trim() ?? '',
      overrides: [
        // §22.5 row 3: a ChatGPT login must not bring the account’s connectors or installed plugins into a cloud turn.
        ...toCodexUnattendedAppsArgs(),
        // Codex does not read OPENAI_BASE_URL. Only a Connector's route, which is no secret, goes on the command line.
        ...(baseUrl && isConnectorRoute('openai', baseUrl) ? ['-c', `openai_base_url=${JSON.stringify(baseUrl)}`] : []),
        ...launch.mcpArgs,
        ...(launch.directive ? ['-c', `developer_instructions=${JSON.stringify(launch.directive)}`] : []),
        // A sealed run's model calls are checked on the way out, so they go uncompressed.
        ...(launch.noWeb ? ['-c', 'web_search="disabled"', '-c', 'features.enable_request_compression=false'] : []),
      ],
      sessionId: thread.sessionId,
      promptArg: useStdin ? '-' : prompt,
    }),
    cwd: thread.worktreePath,
    ...(useStdin ? { stdin: `${prompt}\n` } : {}),
  };
}

/**
 * OpenCode's `run`, as a local chat builds it, without the lookups: its providers, plugins and MCP
 * servers come from the launch env (`OPENCODE_AUTH_CONTENT` holds the keys; `OPENCODE_CONFIG_CONTENT`
 * the servers), never this user's `~/.config/opencode`.
 */
export function isolatedOpencodeTurn(thread: Thread, input: AgentTurnInput, _launch: IsolatedLaunch): TurnCommand {
  const sessionId = thread.sessionId?.trim() || null;
  const model = thread.model?.trim();
  const variant = thread.effort?.trim() ?? '';
  return {
    file: 'opencode',
    args: [
      'run',
      '--dir',
      thread.worktreePath,
      '--format',
      'json',
      // Never `--continue`: it is global under concurrency.
      ...(sessionId ? ['--session', sessionId] : []),
      ...(model ? ['--model', model] : []),
      '--thinking',
      ...(/^(minimal|low|medium|high|max|xhigh)$/i.test(variant) ? ['--variant', variant] : []),
    ],
    cwd: thread.worktreePath,
    // `opencode run` reads the message from a non-TTY stdin, so a long seed avoids ARG_MAX.
    stdin: flattenTurnInput(dropCachedPrefixOnResume(input, sessionId)),
    env: { OPENCODE_PERMISSION: permissionMode(thread).opencodePermission },
  };
}
