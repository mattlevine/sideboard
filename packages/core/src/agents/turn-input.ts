import type { ResolvedMcpServer } from '../store/mcp-servers.js';

/**
 * Turn payload for agent CLIs.
 * `cachedPrefix` is stable context (instructions, conversation seed) sent before
 * the varying current request. Claude Code injects Anthropic cache_control on the
 * assembled API request (system + tools + messages, max 4). Sideboard must not use
 * `--input-format stream-json` for user input or attach cache_control — either
 * adds a fifth breakpoint and triggers API 400 "Found 5".
 */
export interface AgentTurnInput {
  /** Stable prefix — instructions / session seed (cacheable, but no cache_control). */
  cachedPrefix?: string;
  /** Current user/turn content (after the stable prefix). */
  prompt: string;
  /**
   * Standing per-turn reminders (short restatements of `cachedPrefix` rules).
   * Claude appends them to the system prompt (`--append-system-prompt`) so they
   * are cached once instead of accumulating in the conversation on every turn.
   * Other CLIs prepend them to `prompt` on resumed turns only — a fresh turn
   * already carries the full playbook in `cachedPrefix`.
   */
  systemPrompt?: string;
  /**
   * Codex: disable ChatGPT Apps / plugins for this exec (after a fatal
   * plugin MCP). Coordinators also isolate via `isOrchestratorThread`.
   */
  isolateCodexPlugins?: boolean;
  /** Set for a harness that runs as another user than this process (a cloud workspace). */
  isolated?: IsolatedLaunch;
}

/**
 * What an adapter needs to build a turn whose checkout it must not read and
 * whose user it is not: it then looks up nothing on this process's behalf (no
 * user MCP servers, settings, git or SDK) and takes its MCP servers from here.
 */
export interface IsolatedLaunch {
  /** The harness's MCP flags for this launch, and the servers they name. */
  mcpArgs: string[];
  mcpNames: string[];
  /** The launch env, for flags derived from it. No value of it goes on the command line. */
  env: Record<string, string>;
  /** Directories Codex's sandbox may also write (the checkout's git directory). */
  writableRoots: string[];
  /** The registered servers, for a harness that takes them in its request and not as flags (Cursor, ACP). */
  servers?: ResolvedMcpServer[];
  /** Where the image keeps core's runner scripts, if not where isolated-runner-turn.ts expects. */
  runnerDir?: string;
  /** Claude: the checkout's permission rules as `--settings` JSON, read as the agent. */
  settings?: string | undefined;
  /** Said to the agent on every turn: what this launch can reach. */
  directive?: string | undefined;
  /** Claude: the prompt and its permission answers go over stdin (claude-control.ts). */
  permissionChannel?: boolean | undefined;
  /** Claude: the only tools of its own this turn has (`--tools`); unset, all of them. */
  builtinTools?: string | undefined;
  /** No web search or fetch of the harness's own (a sealed cloud run). Claude and Codex. */
  noWeb?: boolean | undefined;
}

export function normalizeTurnInput(
  input: string | AgentTurnInput,
): Required<Pick<AgentTurnInput, 'prompt'>> & AgentTurnInput {
  if (typeof input === 'string') return { prompt: input };
  return {
    prompt: input.prompt,
    cachedPrefix: input.cachedPrefix?.trim() || undefined,
    systemPrompt: input.systemPrompt?.trim() || undefined,
    ...(input.isolateCodexPlugins ? { isolateCodexPlugins: true } : {}),
  };
}

/**
 * Resumed CLI sessions already hold history + first-turn prefix. Re-sending
 * cachedPrefix (worktree playbook, AGENTS.md, artifact docs) doubles tokens.
 */
export function dropCachedPrefixOnResume(
  input: string | AgentTurnInput,
  sessionId: string | null | undefined,
): AgentTurnInput {
  const turn = normalizeTurnInput(input);
  if (sessionId) {
    return {
      prompt: turn.prompt,
      ...(turn.systemPrompt ? { systemPrompt: turn.systemPrompt } : {}),
      ...(turn.isolateCodexPlugins ? { isolateCodexPlugins: true } : {}),
    };
  }
  return turn;
}

/**
 * Flatten to a single string for CLIs that don't accept cache_control blocks
 * (Codex today; OpenCode `run` is plain text — OpenCode applies provider caching
 * internally after it receives the message). `systemPrompt` reminders are
 * folded into the request only when there is no `cachedPrefix` (resumed turns);
 * a fresh turn already carries the full directives.
 */
export function flattenTurnInput(input: string | AgentTurnInput): string {
  const { cachedPrefix, prompt, systemPrompt } = normalizeTurnInput(input);
  if (cachedPrefix) return `${cachedPrefix}\n\n---\n\nCurrent request:\n${prompt}`;
  if (systemPrompt) return `${systemPrompt}\n\n${prompt}`;
  return prompt;
}

/**
 * Split for CLIs with a system-prompt flag (Claude `--append-system-prompt`):
 * reminders go to the system prompt every turn; the user message never carries
 * them.
 */
export function splitTurnInputForSystemPrompt(input: string | AgentTurnInput): {
  promptText: string;
  systemPrompt: string | undefined;
} {
  const turn = normalizeTurnInput(input);
  return {
    promptText: flattenTurnInput({ cachedPrefix: turn.cachedPrefix, prompt: turn.prompt }),
    systemPrompt: turn.systemPrompt,
  };
}

/** Anthropic cache breakpoint shape (used when validating assembled requests). */
export type AnthropicCacheControl = {
  type: 'ephemeral';
  ttl?: '5m' | '1h';
};

/**
 * Anthropic content blocks for Claude stream-json user messages (legacy/tests).
 * Production Claude turns use plain-text `-p` — see claudeAdapter.buildTurn.
 * Always a single text block — never attach cache_control here.
 */
export function buildCachedUserContent(input: string | AgentTurnInput): Array<{
  type: 'text';
  text: string;
}> {
  return [{ type: 'text', text: flattenTurnInput(input) }];
}

/** NDJSON stdin line for `claude -p --input-format stream-json`. */
export function buildClaudeStreamJsonUserMessage(input: string | AgentTurnInput): string {
  return `${JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: buildCachedUserContent(input),
    },
  })}\n`;
}

type CacheControlCarrier = { cache_control?: AnthropicCacheControl; content?: unknown };

type CacheControlWalk = {
  saw5m: boolean;
  invalid: { index: number; ttl: '1h' } | null;
};

function walkCacheControls(
  blocks: CacheControlCarrier[] | undefined,
  saw5m: boolean,
): CacheControlWalk {
  if (!blocks?.length) return { saw5m, invalid: null };
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    const ttl = block.cache_control?.ttl ?? (block.cache_control ? '5m' : null);
    if (ttl === '5m') saw5m = true;
    if (ttl === '1h' && saw5m) return { saw5m, invalid: { index: i, ttl: '1h' } };
    if (Array.isArray(block.content)) {
      const nested = walkCacheControls(block.content as CacheControlCarrier[], saw5m);
      if (nested.invalid) return { saw5m: nested.saw5m, invalid: { index: i, ttl: '1h' } };
      saw5m = nested.saw5m;
    }
  }
  return { saw5m, invalid: null };
}

/**
 * Walk nested Anthropic content blocks and verify 1h breakpoints never follow 5m
 * ones (Anthropic rejects requests that violate this ordering).
 */
export function findInvalidCacheControlTtlOrder(
  blocks: CacheControlCarrier[] | undefined,
): { index: number; ttl: '1h' | '5m' } | null {
  return walkCacheControls(blocks, false).invalid;
}

/** Count cache_control blocks in nested Anthropic content (API max is 4). */
export function countCacheControlBlocks(blocks: CacheControlCarrier[] | undefined): number {
  if (!blocks?.length) return 0;
  let count = 0;
  for (const block of blocks) {
    if (block.cache_control) count++;
    if (Array.isArray(block.content)) {
      count += countCacheControlBlocks(block.content as CacheControlCarrier[]);
    }
  }
  return count;
}

/** Anthropic allows at most four cache_control blocks per request. */
export const MAX_ANTHROPIC_CACHE_CONTROL_BLOCKS = 4;
