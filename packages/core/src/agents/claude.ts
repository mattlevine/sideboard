import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { run } from '../git/run.js';
import {
  claudeChromeEnabled,
  isAbleTimeConnected,
  isLinearConnected, isPosthogConnected,
  resolveClaudeExecutable,
} from '../store/app-settings.js';
import { mcpStatusThinkingFromClaudeInit } from './claude-mcp-status.js';
import type { AgentEvent, AgentStatus, IssueInfo, TokenUsage } from '../types/thread.js';
import {
  BASE_ALLOWED_TOOLS,
  CLAUDE_CHROME_ALLOWED_TOOLS,
  CLAUDE_POSTHOG_CONNECTOR_ALLOWED_TOOLS,
  CLAUDE_PRINT_BG_WAIT_CEILING_MS,
  mcpAllowToolsFromNames,
  sanitizeMcpServerName,
} from './claude-mcp.js';
import { proxyClaudeUserMcp } from '../mcp-ui/host.js';
import { claudeRegisteredMcpEntries, registeredMcpServersForThread } from './registered-mcp.js';
import { claudeAiConnectorNameForId, listClaudeAiConnectors } from '../mcp-ui/claude-connectors.js';
import {
  CLAUDE_POSTHOG_CONNECTOR_SERVER,
  claudePosthogConnectorForTurn,
} from './claude-posthog-connector.js';
import { looksLikeAgentFailureMessage } from './error-detail.js';
import {
  looksLikeConversationSummary,
  looksLikeSkillBody,
  skillCommandFromBody,
  withEventParentId,
} from './message-parts.js';
import {
  brightsyMcpAllowedTools,
  buildInjectedMcpServers,
  mcpServersRecord,
  SIDEBOARD_MCP_ALLOWED_TOOLS,
  shouldInjectBrightsyMcp,
  sideboardWorktreeAllowedTools,
  writeMcpServersConfig,
} from './injected-mcp.js';
import { dropCachedPrefixOnResume, splitTurnInputForSystemPrompt } from './turn-input.js';
import type { AgentAdapter, AttachCommand, TurnCommand } from './types.js';
import { permissionMode } from './types.js';
import { worktreeAgentRpc } from '../agent-rpc/rpc-env.js';
import {
  buildClaudeRpcTurnCommand,
  withClaudePilotRpcTools,
} from './claude-host.js';

export {
  CLAUDE_CHROME_ALLOWED_TOOLS,
  CLAUDE_PRINT_BG_WAIT_CEILING_MS,
  mcpStatusThinkingFromClaudeInit,
};

/** `pnpm dev` scopes the store to `<worktree>/.sideboard/dev-app-data`. */
export function isLocalDevAppDataDir(
  dir = process.env.SIDEBOARD_APP_DATA,
): boolean {
  return /[/\\]\.sideboard[/\\]dev-app-data(?:[/\\]|$)/.test(dir ?? '');
}

/** macOS ARG_MAX ~256KiB — keep `-p` prompt args under this (stdin for larger). */
export const CLAUDE_PROMPT_ARG_MAX = 200_000;


type ContentBlock = {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
};

type ClaudeUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
};

function usageFromClaude(usage: ClaudeUsage | undefined): TokenUsage | null {
  if (!usage) return null;
  // Anthropic: input_tokens is uncached; cache_read / cache_creation are extra.
  const inputTokens = Number(usage.input_tokens ?? 0);
  const outputTokens = Number(usage.output_tokens ?? 0);
  const cacheReadTokens = Number(usage.cache_read_input_tokens ?? 0);
  const cacheWriteTokens = Number(usage.cache_creation_input_tokens ?? 0);
  if (!inputTokens && !outputTokens && !cacheReadTokens && !cacheWriteTokens) return null;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: cacheReadTokens || undefined,
    cacheWriteTokens: cacheWriteTokens || undefined,
  };
}

/**
 * Turn-scoped USD for a Claude `result` event.
 * Prefer summing `modelUsage.*.costUSD` (this call). Do not use
 * `total_cost_usd` when modelUsage is present — after `--resume` that field is
 * session-cumulative and would overcount when Sideboard sums message costs.
 * When only `total_cost_usd` is present, still attach it as `costUsd` plus
 * `sessionCostUsd`; spawn deltas it against prior turns via `withTurnScopedCost`.
 */
function costUsdFromClaudeResult(obj: Record<string, unknown>): number | undefined {
  // CLI has used camelCase (modelUsage / costUSD) and snake_case in some builds.
  const modelUsage = obj.modelUsage ?? obj.model_usage;
  if (modelUsage && typeof modelUsage === 'object') {
    let sum = 0;
    let any = false;
    for (const entry of Object.values(modelUsage as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object') continue;
      const row = entry as { costUSD?: unknown; cost_usd?: unknown };
      const cost = row.costUSD ?? row.cost_usd;
      if (cost != null && Number.isFinite(Number(cost))) {
        sum += Number(cost);
        any = true;
      }
    }
    if (any) return sum;
  }
  const totalCost = obj.total_cost_usd ?? obj.totalCostUsd;
  if (totalCost != null && Number.isFinite(Number(totalCost))) {
    return Number(totalCost);
  }
  return undefined;
}

function sessionCostUsdFromClaudeResult(obj: Record<string, unknown>): number | undefined {
  const totalCost = obj.total_cost_usd ?? obj.totalCostUsd;
  if (totalCost != null && Number.isFinite(Number(totalCost))) {
    return Number(totalCost);
  }
  return undefined;
}

/** Pull a human-readable error out of a Claude stream-json `result` event. */
export function claudeResultErrorDetail(obj: Record<string, unknown>): string | null {
  const isError =
    Boolean(obj.is_error) ||
    (typeof obj.subtype === 'string' && /^error/i.test(obj.subtype));

  const fromResult = typeof obj.result === 'string' ? obj.result.trim() : '';
  // Session/weekly limits often arrive as a short result (no is_error), then exit 1.
  // A normal answer that mentions "rate limit" or "401" must stay on stdout.
  const shortFailure =
    fromResult.length > 0 &&
    fromResult.length <= 300 &&
    !fromResult.includes('\n') &&
    looksLikeAgentFailureMessage(fromResult);
  if (fromResult && (isError || shortFailure)) {
    return fromResult;
  }
  if (!isError) return null;

  const errors = obj.errors;
  if (Array.isArray(errors)) {
    const parts = errors
      .map((e) => {
        if (typeof e === 'string') return e.trim();
        if (e && typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string') {
          return (e as { message: string }).message.trim();
        }
        return '';
      })
      .filter(Boolean);
    if (parts.length) return parts.join('; ');
  }

  if (typeof obj.error === 'string' && obj.error.trim()) return obj.error.trim();
  if (typeof obj.subtype === 'string' && obj.subtype) {
    return obj.subtype.replace(/^error[_-]?/i, '').replace(/_/g, ' ') || 'Claude turn failed';
  }
  return 'Claude turn failed';
}

function toolResultContent(block: ContentBlock): string | undefined {
  if (typeof block.content === 'string') return block.content;
  if (Array.isArray(block.content)) {
    return block.content
      .map((c) =>
        typeof c === 'string'
          ? c
          : c && typeof c === 'object' && 'text' in c
            ? String((c as { text?: string }).text ?? '')
            : '',
      )
      .join('');
  }
  if (block.content != null) return JSON.stringify(block.content);
  return undefined;
}

function skillToolEventsFromBody(text: string, parentId?: string): AgentEvent[] {
  const command = skillCommandFromBody(text) ?? 'skill';
  const id = `skill-${command}`;
  return [
    withEventParentId(
      { type: 'tool_use', id, name: 'Skill', input: { skill: command } },
      parentId,
    ),
    withEventParentId({ type: 'tool_result', id, content: text }, parentId),
  ];
}

function compactToolEventsFromBody(text: string, parentId?: string): AgentEvent[] {
  const id = 'compact-summary';
  return [
    withEventParentId(
      { type: 'tool_use', id, name: 'Compact', input: { trigger: 'injected' } },
      parentId,
    ),
    withEventParentId({ type: 'tool_result', id, content: text }, parentId),
  ];
}

function eventsFromInjectedUserText(text: string, parentId?: string): AgentEvent[] {
  if (looksLikeSkillBody(text)) return skillToolEventsFromBody(text, parentId);
  if (looksLikeConversationSummary(text)) return compactToolEventsFromBody(text, parentId);
  return [];
}

function eventsFromAssistantText(text: string, parentId?: string): AgentEvent[] {
  if (looksLikeSkillBody(text)) return skillToolEventsFromBody(text, parentId);
  return [withEventParentId({ type: 'stdout', data: text }, parentId)];
}

/**
 * Claude `user` stream events are tool results and injected context (skills,
 * slash commands, hooks) — never the human's chat (Sideboard already stored
 * that). Painting their text as stdout makes a skill body look like the agent
 * wrote it.
 */
function eventsFromUserContent(
  content: ContentBlock[] | string | undefined,
  parentId?: string,
): AgentEvent[] {
  if (typeof content === 'string' && content.trim()) {
    return eventsFromInjectedUserText(content, parentId);
  }
  if (!Array.isArray(content) || content.length === 0) return [];
  const out: AgentEvent[] = [];
  const injected: AgentEvent[] = [];
  for (const block of content) {
    if (!block?.type) continue;
    if (block.type === 'tool_use' && block.id && block.name) {
      out.push(
        withEventParentId(
          {
            type: 'tool_use',
            id: block.id,
            name: block.name,
            input: block.input,
          },
          parentId,
        ),
      );
      continue;
    }
    if (block.type === 'tool_result' && block.tool_use_id) {
      out.push(
        withEventParentId(
          {
            type: 'tool_result',
            id: block.tool_use_id,
            content: toolResultContent(block),
            isError: Boolean(block.is_error),
          },
          parentId,
        ),
      );
      continue;
    }
    if (block.type === 'text' && block.text) {
      injected.push(...eventsFromInjectedUserText(block.text, parentId));
    }
  }
  if (out.length === 0 && injected.length === 0) return [];
  return [...out, ...injected];
}

function eventsFromContentBlocks(
  blocks: ContentBlock[] | undefined,
  parentId?: string,
): AgentEvent[] {
  if (!blocks?.length) return [];
  const out: AgentEvent[] = [];
  for (const block of blocks) {
    if (!block?.type) continue;
    if (block.type === 'text' && block.text) {
      out.push(...eventsFromAssistantText(block.text, parentId));
      continue;
    }
    if ((block.type === 'thinking' || block.type === 'redacted_thinking') && block.thinking) {
      out.push(withEventParentId({ type: 'thinking', data: block.thinking }, parentId));
      continue;
    }
    if (block.type === 'tool_use' && block.id && block.name) {
      out.push(
        withEventParentId(
          {
            type: 'tool_use',
            id: block.id,
            name: block.name,
            input: block.input,
          },
          parentId,
        ),
      );
      continue;
    }
    if (block.type === 'tool_result' && block.tool_use_id) {
      out.push(
        withEventParentId(
          {
            type: 'tool_result',
            id: block.tool_use_id,
            content: toolResultContent(block),
            isError: Boolean(block.is_error),
          },
          parentId,
        ),
      );
    }
  }
  return out;
}

function claudeParentToolUseId(obj: Record<string, unknown>): string | undefined {
  const nested =
    obj.event && typeof obj.event === 'object' && !Array.isArray(obj.event)
      ? (obj.event as Record<string, unknown>)
      : undefined;
  for (const id of [obj.parent_tool_use_id, nested?.parent_tool_use_id]) {
    if (typeof id === 'string' && id.trim()) return id.trim();
  }
  return undefined;
}

function claudeString(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/**
 * Background Agent/Task progress lives on `system/task_*` (and API retries on
 * `system/api_retry`). Every Claude system event also carries session_id — if
 * we treat that as the parent session, those events vanish and a nested
 * `system/init` steals `--resume` for the next turn.
 */
function eventsFromClaudeSystem(obj: Record<string, unknown>): AgentEvent | AgentEvent[] | null {
  const subtype = claudeString(obj, 'subtype') ?? '';
  const parentId = claudeParentToolUseId(obj);

  if (subtype === 'init') {
    if (parentId) return null;
    const sid = claudeString(obj, 'session_id');
    const mcpNote = mcpStatusThinkingFromClaudeInit(obj);
    const events: AgentEvent[] = [];
    if (sid) events.push({ type: 'session_id', data: sid });
    if (mcpNote) events.push({ type: 'thinking', data: mcpNote, replace: true });
    if (events.length === 0) return null;
    return events.length === 1 ? events[0]! : events;
  }

  if (subtype === 'task_started') {
    const id =
      claudeString(obj, 'tool_use_id') ?? claudeString(obj, 'task_id');
    if (!id) return null;
    const description = claudeString(obj, 'description');
    const taskType = claudeString(obj, 'task_type');
    const prompt = claudeString(obj, 'prompt');
    return withEventParentId(
      {
        type: 'tool_use',
        id,
        name: taskType || 'Agent',
        input: {
          ...(description ? { description } : {}),
          ...(prompt ? { prompt } : {}),
          ...(claudeString(obj, 'task_id') ? { task_id: claudeString(obj, 'task_id') } : {}),
        },
      },
      parentId,
    );
  }

  if (subtype === 'task_notification') {
    const id =
      claudeString(obj, 'tool_use_id') ?? claudeString(obj, 'task_id') ?? parentId;
    if (!id) return null;
    const status = claudeString(obj, 'status') ?? 'working';
    const tools = typeof obj.tool_uses === 'number' ? obj.tool_uses : undefined;
    const durationMs = typeof obj.duration_ms === 'number' ? obj.duration_ms : undefined;
    const lastTool =
      claudeString(obj, 'last_tool') ??
      claudeString(obj, 'current_tool') ??
      claudeString(obj, 'tool');
    const snapshot = [
      status,
      tools != null ? `${tools} tools` : null,
      durationMs != null ? `${Math.round(durationMs / 1000)}s` : null,
      lastTool,
    ]
      .filter((bit): bit is string => Boolean(bit))
      .join(' · ');
    return [
      {
        type: 'tool_use',
        id,
        name: claudeString(obj, 'task_type') || 'Agent',
        input: {
          live_status: status,
          ...(tools != null ? { live_tool_uses: tools } : {}),
          ...(durationMs != null ? { live_duration_ms: durationMs } : {}),
          ...(lastTool ? { live_last_tool: lastTool } : {}),
        },
      },
      withEventParentId(
        { type: 'thinking', data: snapshot, replace: true },
        id,
      ),
    ];
  }

  if (subtype === 'api_retry') {
    const attempt = obj.attempt;
    const max = obj.max_retries;
    const delay = obj.retry_delay_ms;
    return {
      type: 'thinking',
      data: `API retry ${attempt ?? '?'}/${max ?? '?'}${
        typeof delay === 'number' ? ` (wait ${delay}ms)` : ''
      }`,
    };
  }

  if (subtype === 'status') {
    const status = claudeString(obj, 'status');
    if (status === 'compacting') {
      return { type: 'thinking', data: 'Compressing context…', replace: true };
    }
    return null;
  }

  if (subtype === 'compact_boundary' || subtype === 'compact') {
    const meta = compactMetadataFromClaude(obj);
    const trigger = meta.trigger ? ` (${meta.trigger})` : '';
    const thinking: AgentEvent = {
      type: 'thinking',
      data: `Context compressed${trigger}`,
      replace: true,
    };
    if (meta.postTokens != null && meta.postTokens > 0 && !parentId) {
      return [
        thinking,
        {
          type: 'usage',
          data: {
            inputTokens: 0,
            outputTokens: 0,
            lastRequestTokens: meta.postTokens,
          },
          scope: 'request',
        },
      ];
    }
    return thinking;
  }

  return null;
}

function compactMetadataFromClaude(obj: Record<string, unknown>): {
  trigger?: string;
  postTokens?: number;
} {
  const raw = obj.compactMetadata ?? obj.compact_metadata;
  if (!raw || typeof raw !== 'object') return {};
  const meta = raw as Record<string, unknown>;
  const trigger =
    typeof meta.trigger === 'string' && meta.trigger.trim()
      ? meta.trigger.trim()
      : undefined;
  const post = meta.postTokens ?? meta.post_tokens;
  const postTokens =
    typeof post === 'number' && Number.isFinite(post) && post > 0
      ? Math.round(post)
      : undefined;
  return { trigger, postTokens };
}

export const claudeAdapter: AgentAdapter = {
  kind: 'claude',

  async detect(): Promise<AgentStatus> {
    const claude = resolveClaudeExecutable();
    if (claude !== 'claude') {
      if (!existsSync(claude)) {
        return {
          agent: 'claude',
          installed: false,
          authenticated: false,
          linearMcp: false,
          warnings: [],
          reason: `Claude Code executable not found: ${claude}`,
        };
      }
    } else {
      const which = await run('which', ['claude'], { reject: false });
      if (which.exitCode !== 0) {
        return {
          agent: 'claude',
          installed: false,
          authenticated: false,
          linearMcp: false,
          warnings: [],
          reason: 'claude CLI not found on PATH',
        };
      }
    }

    const auth = await run(claude, ['auth', 'status'], {
      reject: false,
      timeoutMs: 5_000,
    });
    const authenticated = auth.exitCode === 0;

    // Do not spawn `claude mcp list` during detect or buildTurn — it connects
    // to every server using process.cwd(). `pnpm dev` from a Sideboard worktree
    // makes that the Sideboard repo, so the probe nests Sideboard MCP and
    // never returns. Ticket sources use Account integrations, not agent Linear.
    return {
      agent: 'claude',
      installed: true,
      authenticated,
      linearMcp: false,
      warnings: [],
      reason: authenticated
        ? undefined
        : 'claude auth status failed — run `claude auth login`',
    };
  },

  async buildTurn(thread, input): Promise<TurnCommand> {
    const claude = resolveClaudeExecutable();
    const sessionId = await this.resolveSessionId(thread.worktreePath, thread.sessionId);
    // Resumed sessions already carry history via --resume; a prefix here only
    // bloats the user message and can push Claude Code past 4 cache breakpoints.
    const effective = dropCachedPrefixOnResume(input, sessionId);
    // Per-turn reminders ride on --append-system-prompt: one cached system block
    // instead of ~400 tokens added to the conversation history every turn.
    let { promptText, systemPrompt } = splitTurnInputForSystemPrompt(effective);
    const useStdin = promptText.length > CLAUDE_PROMPT_ARG_MAX;

    if (process.env.SIDEBOARD_DEBUG_CLAUDE_TURN === '1') {
      console.error(
        `[sideboard/claude] promptChars=${promptText.length} resumed=${Boolean(sessionId)} stdin=${useStdin}`,
      );
    }

    const mode = permissionMode(thread);
    const { isOrchestratorThread } = await import('../store/global-workspace.js');
    const isOrchestrator = isOrchestratorThread(thread);
    const rpc = worktreeAgentRpc(isOrchestrator);
    const injectedServers = await buildInjectedMcpServers({
      includeSideboard: true,
      includeBrightsy: shouldInjectBrightsyMcp(thread, {
        orchestrator: isOrchestrator,
      }),
      orchestratorThreadId: isOrchestrator ? thread.id : null,
      threadId: thread.id,
      rpcNativeTools: Boolean(rpc),
    });
    const injectedBrightsyNames = injectedServers
      .filter((s) => s.name === 'brightsy' || s.name.startsWith('brightsy_'))
      .map((s) => s.name);
    // Orchestrators keep Bash/Read/etc (inspect child worktrees by absolute path)
    // plus Sideboard MCP for fleet control. Identity prompts forbid treating the
    // synthetic global cwd as a project worktree.
    const chromeOn = claudeChromeEnabled();
    // `--strict-mcp-config` only loads the temp file. Copy user ~/.claude.json
    // servers (not sideboard/brightsy) into it so Gmail/etc. still work, and
    // only auto-approve names we actually wrote. Coordinators stay injected-only
    // so HTTP connectors cannot hang the first find-work turn.
    const { entries: proxiedMcp, connectorServers } = await proxyClaudeUserMcp(isOrchestrator, [
      thread.repoPath,
      thread.worktreePath,
    ]);
    // Settings → Connectors → MCP servers this project allows (coordinators stay
    // injected-only). Sideboard / Brightsy still win a name in mcpServersRecord.
    const userMcpEntries = isOrchestrator ? proxiedMcp : { ...proxiedMcp, ...claudeRegisteredMcpEntries(registeredMcpServersForThread(thread)) };
    // claude.ai connectors from the account list ride the same loopback, but
    // their claude.ai tool policy ("Ask each time") does not reach a loopback
    // server. Leave them out of `--allowedTools` so each tool goes through the
    // normal permission ask (or the chat's `approvedMcpServers`).
    const autoApprovedMcp = new Set(
      Object.keys(userMcpEntries).filter((name) => !connectorServers.includes(name)),
    );
    // `--strict-mcp-config` does not fetch claude.ai connectors itself (Claude
    // Code 2.1.322+). When Sideboard PostHog is not signed in, the PostHog
    // connector stays auto-approved like before: from the list when it is
    // there, otherwise as a dynamic `claudeai-proxy` entry.
    const posthogConnector =
      !isOrchestrator && !isPosthogConnected() ? await claudePosthogConnectorForTurn() : null;
    if (posthogConnector) {
      // The connector list may already carry PostHog under its own display
      // name (`claude_ai_PostHog_EU`). Load it once, and name the server that
      // actually loaded in the hint.
      const has = (name: string) => Object.prototype.hasOwnProperty.call(userMcpEntries, name);
      const listed = claudeAiConnectorNameForId(
        await listClaudeAiConnectors().catch(() => []),
        posthogConnector.id,
      );
      let server = CLAUDE_POSTHOG_CONNECTOR_SERVER;
      if (listed && has(listed)) server = listed;
      else if (!has(CLAUDE_POSTHOG_CONNECTOR_SERVER)) {
        userMcpEntries[CLAUDE_POSTHOG_CONNECTOR_SERVER] = { ...posthogConnector };
      }
      autoApprovedMcp.add(server);
      const tools = `mcp__${sanitizeMcpServerName(server)}__*`;
      const hint = `PostHog: Settings → Connectors is not signed in. This turn loads the claude.ai PostHog connector (\`${server}\`, tools \`${tools}\`). Use those tools. Do not say PostHog is unavailable.`;
      systemPrompt = systemPrompt ? `${systemPrompt}\n\n${hint}` : hint;
    }
    // The env blocks an explicit claudeai-proxy too. Keep it for orchestrators,
    // and for local dev only when this turn did not pass the PostHog connector.
    const isolateClaudeAiMcp = isOrchestrator || (isLocalDevAppDataDir() && !posthogConnector);
    let allowedTools: string[];
    if (isOrchestrator) {
      allowedTools = [
        ...BASE_ALLOWED_TOOLS,
        ...SIDEBOARD_MCP_ALLOWED_TOOLS,
        ...brightsyMcpAllowedTools(injectedBrightsyNames),
        ...mcpAllowToolsFromNames(thread.approvedMcpServers ?? [])];
    } else {
      allowedTools = [
        ...BASE_ALLOWED_TOOLS,
        ...mcpAllowToolsFromNames([...autoApprovedMcp, ...(thread.approvedMcpServers ?? [])]),
        ...sideboardWorktreeAllowedTools({
          github: true,
          linear: isLinearConnected(),
          abletime: isAbleTimeConnected(),
          planMode: thread.planMode,
          posthog: isPosthogConnected(),
        }),
        ...brightsyMcpAllowedTools(injectedBrightsyNames),
        ...(isPosthogConnected() ? [] : CLAUDE_POSTHOG_CONNECTOR_ALLOWED_TOOLS),
      ];
    }
    if (chromeOn) {
      allowedTools = [...allowedTools, ...CLAUDE_CHROME_ALLOWED_TOOLS];
    }
    if (rpc) {
      return buildClaudeRpcTurnCommand({
        prompt: promptText,
        cwd: thread.worktreePath,
        sessionId,
        model: thread.model,
        effort: thread.effort ?? (thread.fast ? 'low' : 'high'),
        permissionMode: mode.claude,
        systemPrompt,
        claudePath: claude,
        chrome: chromeOn,
        mcpServers: mcpServersRecord(injectedServers, userMcpEntries),
        allowedTools: withClaudePilotRpcTools(allowedTools),
        agentRpc: rpc,
        isolateClaudeAiMcp,
      });
    }
    // Plain-text `-p` prompt. stream-json input was merged into the API request and
    // tripped Claude's cache_control limit ("Found 5") after Sideboard stopped adding one.
    const args = [
      '-p',
      ...(useStdin ? [] : [promptText]),
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-mode',
      mode.claude,
      ...(mode.claude === 'bypassPermissions' ? ['--dangerously-skip-permissions'] : []),
    ];
    if (systemPrompt) {
      args.push('--append-system-prompt', systemPrompt);
    }
    const mcpConfigPath = writeMcpServersConfig(injectedServers, userMcpEntries);
    if (mcpConfigPath) {
      args.push('--mcp-config', mcpConfigPath);
      // Always strict: worktree turns otherwise merge ~/.claude.json (user
      // `sideboard` → Sideboard.app) plus project MCP from inherited Electron
      // PWD (`pnpm dev` cwd is apps/desktop). That nests MCP and never
      // returns — same hang as `claude mcp list`. Orchestrators already
      // needed this so Linear/Gmail HTTP connectors could not flap the
      // first “find me work” turn.
      args.push('--strict-mcp-config');
    }
    if (chromeOn) {
      args.push('--chrome');
    }
    if (useStdin) {
      args.push('--input-format', 'text');
    }
    for (const tool of allowedTools) {
      args.push('--allowedTools', tool);
    }
    if (thread.model) {
      args.push('--model', thread.model);
    }
    const effort =
      thread.effort ?? (thread.fast ? ('low' as const) : ('high' as const));
    args.push('--effort', effort);
    if (sessionId) {
      args.push('--resume', sessionId);
    }
    return {
      file: claude,
      args,
      cwd: thread.worktreePath,
      stdin: useStdin ? `${promptText}\n` : undefined,
      ...(mcpConfigPath ? { cleanupDirs: [dirname(mcpConfigPath)] } : {}),
      // Nested Task/Agent thinking+text in stream-json (Claude Code 2.1.211+).
      // Raise the -p background-agent wait so long TaskOutput polls are not
      // abandoned at Claude Code’s 10-minute default.
      env: {
        CLAUDE_CODE_FORWARD_SUBAGENT_TEXT: '1',
        CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS:
          process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS ??
          String(CLAUDE_PRINT_BG_WAIT_CEILING_MS),
        // Current Claude Code does not fetch claude.ai connectors under
        // `--strict-mcp-config`. The env is the off switch for older builds
        // that still fetched the whole account list, and it also refuses an
        // explicit claudeai-proxy. Orchestrators always set it. Local dev sets
        // it only when this turn is not passing the PostHog connector.
        ...(isolateClaudeAiMcp ? { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' } : {}),
      },
    };
  },

  parseEvent(line: string): AgentEvent | AgentEvent[] | null {
    const trimmed = line.trim();
    if (!trimmed) return null;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;

      // Nearly every Claude stream-json event includes session_id — only treat
      // top-level system/init as a session event. Returning early on any
      // session_id drops assistant/result text, task_started / task_notification
      // (background Agent polls), and nested inits that would steal --resume.
      if (obj.type === 'system') {
        return eventsFromClaudeSystem(obj);
      }

      if (obj.type === 'assistant' || obj.type === 'user') {
        const parentId = claudeParentToolUseId(obj);
        const message = (
          obj as { message?: { content?: ContentBlock[] | string; usage?: ClaudeUsage } }
        ).message;
        const events =
          obj.type === 'user'
            ? eventsFromUserContent(message?.content, parentId)
            : eventsFromContentBlocks(
                Array.isArray(message?.content) ? message.content : undefined,
                parentId,
              );
        // Nested subagent messages carry their own (smaller) context. Counting
        // them overwrites the parent turn's occupancy indicator.
        if (obj.type === 'assistant' && !parentId) {
          const usage = usageFromClaude(message?.usage);
          const messageId =
            message && typeof (message as { id?: unknown }).id === 'string'
              ? (message as { id: string }).id
              : undefined;
          if (usage) {
            events.push({
              type: 'usage',
              data: usage,
              scope: 'request',
              ...(messageId ? { messageId } : {}),
            });
          }
        }
        // For assistant snapshots after streaming, prefer tool/thinking blocks;
        // text may duplicate stream deltas (spawn dedupes stdout).
        if (events.length === 0) return null;
        return events.length === 1 ? events[0]! : events;
      }

      // Token streaming from --include-partial-messages
      if (obj.type === 'stream_event') {
        const parentId = claudeParentToolUseId(obj);
        const event = (
          obj as {
            event?: {
              type?: string;
              delta?: {
                type?: string;
                text?: string;
                thinking?: string;
                partial_json?: string;
              };
              content_block?: ContentBlock;
            };
          }
        ).event;
        if (!event) return null;
        if (event.type === 'content_block_start' && event.content_block) {
          const block = event.content_block;
          if (block.type === 'tool_use' && block.id && block.name) {
            return withEventParentId(
              {
                type: 'tool_use',
                id: block.id,
                name: block.name,
                input: block.input,
              },
              parentId,
            );
          }
          if (block.type === 'thinking' && block.thinking) {
            return withEventParentId({ type: 'thinking', data: block.thinking }, parentId);
          }
          return null;
        }
        if (event.type === 'content_block_delta' && event.delta) {
          if (event.delta.text) {
            return withEventParentId({ type: 'stdout', data: event.delta.text }, parentId);
          }
          if (event.delta.thinking) {
            return withEventParentId({ type: 'thinking', data: event.delta.thinking }, parentId);
          }
          return null;
        }
        return null;
      }

      if (obj.type === 'content_block_delta') {
        const parentId = claudeParentToolUseId(obj);
        const delta = (obj as { delta?: { text?: string; thinking?: string } }).delta;
        if (delta?.text) return withEventParentId({ type: 'stdout', data: delta.text }, parentId);
        if (delta?.thinking) {
          return withEventParentId({ type: 'thinking', data: delta.thinking }, parentId);
        }
        return null;
      }

      // Final result mirrors assistant text; spawn dedupes when both appear. It also
      // carries the turn's total usage (aggregated across every API call Claude made).
      // Error results (credits, limits, API failures, …) must land on stderr so
      // lastError isn't just a bare "exit 1".
      if (obj.type === 'result') {
        const events: AgentEvent[] = [];
        const errorDetail = claudeResultErrorDetail(obj);
        if (errorDetail) {
          events.push({ type: 'stderr', data: errorDetail });
        } else {
          const text = (obj as { result?: unknown }).result;
          if (typeof text === 'string' && text) {
            events.push(...eventsFromAssistantText(text));
          }
        }
        const usage = usageFromClaude((obj as { usage?: ClaudeUsage }).usage);
        if (usage) {
          const costUsd = costUsdFromClaudeResult(obj);
          if (costUsd != null) usage.costUsd = costUsd;
          const sessionCostUsd = sessionCostUsdFromClaudeResult(obj);
          if (sessionCostUsd != null) usage.sessionCostUsd = sessionCostUsd;
          events.push({ type: 'usage', data: usage, scope: 'turn' });
        }
        if (events.length === 0) return null;
        return events.length === 1 ? events[0]! : events;
      }

      return null;
    } catch {
      return { type: 'stdout', data: line };
    }
  },

  async resolveSessionId(_worktreePath, cached): Promise<string | null> {
    // Prefer cached id; Claude's --continue is cwd-scoped but we always pass
    // an explicit --resume when we have one. Fresh sessions get their id from
    // the stream-json init event.
    return cached;
  },

  async buildAttach(thread): Promise<AttachCommand> {
    const claude = resolveClaudeExecutable();
    const sessionId = await this.resolveSessionId(thread.worktreePath, thread.sessionId);
    const args = sessionId ? ['--resume', sessionId] : [];
    if (claudeChromeEnabled()) {
      args.push('--chrome');
    }
    return { file: claude, args, cwd: thread.worktreePath };
  },

  async listLinearIssues(_repoPath: string): Promise<IssueInfo[]> {
    const { listAssignedLinearIssues } = await import('./linear-list.js');
    return listAssignedLinearIssues();
  },
};
