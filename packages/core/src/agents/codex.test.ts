import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CODEX_PROMPT_ARG_MAX, codexAdapter } from './codex.js';
import { isolatedCodexTurn } from './isolated-turn.js';
import * as orchMcpIsolation from './orch-mcp-isolation.js';

const baseThread = {
  id: 't1',
  agent: 'codex' as const,
  worktreePath: '/tmp/wt',
  repoPath: '/tmp/repo',
  sessionId: null as string | null,
  autonomy: 'default' as const,
  model: null,
  effort: 'high',
    fast: false,
  planMode: false,
  messages: [],
  attachments: [],
  status: 'idle' as const,
  branch: 'main',
  createdAt: '',
  updatedAt: '',
  ref: 't1',
};

describe('codexAdapter.buildTurn', () => {
  beforeEach(() => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sideboard-codex-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    vi.stubEnv('CODEX_HOME', dataDir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('opens interactive resume instead of headless exec', async () => {
    const cmd = await codexAdapter.buildAttach({ ...baseThread, sessionId: 'thread-abc' });
    expect(cmd.args).toEqual(['resume', '--cd', '/tmp/wt', 'thread-abc']);
    expect(cmd.cwd).toBe('/tmp/wt');
  });

  it('gives interactive resume the chat\'s folder, as an option before the session id', async () => {
    // A session that came from another machine starts in the folder it was made in without --cd.
    const cmd = await codexAdapter.buildAttach({ ...baseThread, worktreePath: '/cloud/ws/checkout', sessionId: 'thread-abc' });
    expect(cmd.args.indexOf('--cd')).toBe(cmd.args.indexOf('resume') + 1);
    expect(cmd.args[cmd.args.indexOf('--cd') + 1]).toBe('/cloud/ws/checkout');
    expect(cmd.args.at(-1)).toBe('thread-abc');
  });

  it('uses read-only sandbox in plan mode', async () => {
    const cmd = await codexAdapter.buildTurn(
      { ...baseThread, planMode: true },
      { prompt: 'plan migration' },
    );
    expect(cmd.args).toContain('--sandbox');
    expect(cmd.args[cmd.args.indexOf('--sandbox') + 1]).toBe('read-only');
  });

  it('passes flattened plain-text prompt as positional arg (no cache markers)', async () => {
    const cmd = await codexAdapter.buildTurn(baseThread, {
      cachedPrefix: 'AGENTS.md body',
      prompt: 'fix the bug',
    });
    expect(cmd.args[0]).toBe('exec');
    expect(cmd.args.at(-1)).toContain('AGENTS.md body');
    expect(cmd.args.at(-1)).toContain('fix the bug');
    expect(cmd.args).not.toContain('-');
    expect(cmd.stdin).toBeUndefined();
    expect(cmd.args).toContain('--json');
    expect(cmd.args).not.toContain('--ask-for-approval');
    expect(cmd.args.slice(1, -1)).toContain('approval_policy="never"');
  });

  it('uses resume with explicit session id (never --last)', async () => {
    const cmd = await codexAdapter.buildTurn(
      { ...baseThread, sessionId: 'thread-abc' },
      { cachedPrefix: 'stable prefix', prompt: 'next step' },
    );
    expect(cmd.args[0]).toBe('exec');
    expect(cmd.args.slice(-3)).toEqual(['resume', 'thread-abc', 'next step']);
    expect(cmd.args.at(-1)).not.toContain('stable prefix');
    expect(cmd.args.indexOf('--cd')).toBeLessThan(cmd.args.indexOf('resume'));
    expect(cmd.args.indexOf('--sandbox')).toBeLessThan(cmd.args.indexOf('resume'));
    expect(cmd.args).not.toContain('--last');
  });

  it('uses stdin sentinel for oversized prompts', async () => {
    const big = 'x'.repeat(CODEX_PROMPT_ARG_MAX + 1);
    const cmd = await codexAdapter.buildTurn(baseThread, { prompt: big });
    expect(cmd.args.at(-1)).toBe('-');
    expect(cmd.stdin).toBe(`${big}\n`);
  });

  it('injects Sideboard MCP via -c mcp_servers overrides', async () => {
    const cmd = await codexAdapter.buildTurn(baseThread, { prompt: 'list threads' });
    expect(cmd.args).toContain('-c');
    const cfg = cmd.args.filter((_, i) => cmd.args[i - 1] === '-c');
    expect(cfg.some((c) => c.startsWith('mcp_servers.sideboard.command='))).toBe(true);
  });

  it('skips git-repo trust check (global orchestration cwd is not a git repo)', async () => {
    const cmd = await codexAdapter.buildTurn(baseThread, { prompt: 'list threads' });
    expect(cmd.args).toContain('--skip-git-repo-check');
  });

  it('a cloud turn starts outside a git repository too, and with no web search when the run is sealed', () => {
    const turn = (noWeb: boolean) => isolatedCodexTurn(baseThread as never, { prompt: 'count them' }, { mcpArgs: [], mcpNames: [], env: {}, writableRoots: [], noWeb }).args;
    expect(turn(false)).toContain('--skip-git-repo-check');
    expect(turn(false)).not.toContain('web_search="disabled"');
    expect(turn(true)).toContain('web_search="disabled"');
  });

  it('forwards git auth env through Codex sandbox (Keychain is unreachable there)', async () => {
    const cmd = await codexAdapter.buildTurn(baseThread, { prompt: 'push' });
    const cfg = cmd.args.filter((_, i) => cmd.args[i - 1] === '-c');
    expect(cfg).toContain('model_reasoning_effort="high"');
    expect(cfg).toContain('shell_environment_policy.inherit="all"');
    expect(cfg).not.toContain('shell_environment_policy.ignore_default_excludes=true');
    expect(cfg.some((c) => c.includes('TOKEN') || c.includes('SECRET'))).toBe(false);
    expect(cfg).toContain('sandbox_workspace_write.network_access=true');
    const writable = cfg.find((c) => c.startsWith('sandbox_workspace_write.writable_roots='));
    expect(writable).toBeTruthy();
    expect(writable).toContain('sideboard-git-auth');
  });

  it('does not enable workspace-write network in plan mode', async () => {
    const cmd = await codexAdapter.buildTurn(
      { ...baseThread, planMode: true },
      { prompt: 'plan migration' },
    );
    const cfg = cmd.args.filter((_, i) => cmd.args[i - 1] === '-c');
    expect(cfg).toContain('shell_environment_policy.inherit="all"');
    expect(cfg).not.toContain('sandbox_workspace_write.network_access=true');
  });

  it('uses danger-full-access sandbox for orchestration threads', async () => {
    const cmd = await codexAdapter.buildTurn(
      { ...baseThread, sourceType: 'orchestration' } as typeof baseThread & {
        sourceType: 'orchestration';
      },
      { prompt: 'create a thread' },
    );
    expect(cmd.args[cmd.args.indexOf('--sandbox') + 1]).toBe('danger-full-access');
  });

  it('keeps Codex plugins on worktree turns; isolates Apps/plugins on orchestration', async () => {
    const work = await codexAdapter.buildTurn(baseThread, { prompt: 'find work' });
    const orch = await codexAdapter.buildTurn(
      { ...baseThread, sourceType: 'orchestration' } as typeof baseThread & {
        sourceType: 'orchestration';
      },
      { prompt: 'find work' },
    );
    expect(work.args).not.toContain('features.plugins=false');
    expect(work.args).not.toContain('features.apps=false');
    expect(work.args).not.toContain('apps.posthog.enabled=false');
    expect(work.args).not.toContain('mcp_servers.posthog.enabled=false');
    expect(orch.args).toContain('features.apps=false');
    expect(orch.args).toContain('apps._default.enabled=false');
    expect(orch.args).toContain('features.plugins=false');
    expect(orch.args).toContain('apps.posthog.enabled=false');
    expect(orch.args).not.toContain('mcp_servers.posthog.enabled=false');
  });

  it('isolates Apps/plugins on a worktree turn after isolateCodexPlugins', async () => {
    const cmd = await codexAdapter.buildTurn(
      { ...baseThread, isolateCodexPlugins: true },
      { prompt: 'continue without the plugin' },
    );
    expect(cmd.args).toContain('features.plugins=false');
    expect(cmd.args).toContain('features.apps=false');
    expect(cmd.args).not.toContain('mcp_servers.posthog.enabled=false');
  });

  it('disables user Codex MCP servers on orchestration turns only', async () => {
    const spy = vi
      .spyOn(orchMcpIsolation, 'listUserCodexMcpNames')
      .mockReturnValue(['linear']);
    try {
      const orch = await codexAdapter.buildTurn(
        { ...baseThread, sourceType: 'orchestration' } as typeof baseThread & {
          sourceType: 'orchestration';
        },
        { prompt: 'find work' },
      );
      const work = await codexAdapter.buildTurn(baseThread, { prompt: 'find work' });
      expect(orch.args).toContain('mcp_servers.linear.enabled=false');
      expect(work.args).not.toContain('mcp_servers.linear.enabled=false');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('codexAdapter.parseEvent', () => {
  it('extracts usage from turn.completed', () => {
    const event = codexAdapter.parseEvent(
      JSON.stringify({
        type: 'turn.completed',
        usage: {
          input_tokens: 24763,
          cached_input_tokens: 20000,
          output_tokens: 122,
          reasoning_output_tokens: 40,
        },
      }),
    );
    expect(event).toEqual({
      type: 'usage',
      data: { inputTokens: 4763, outputTokens: 122, cacheReadTokens: 20000 },
      scope: 'turn',
    });
  });

  it('prefers last_token_usage over the session total', () => {
    const event = codexAdapter.parseEvent(
      JSON.stringify({
        type: 'turn.completed',
        last_token_usage: { input_tokens: 100, output_tokens: 10 },
        total_token_usage: { input_tokens: 9000, output_tokens: 800 },
      }),
    );
    expect(event).toEqual({
      type: 'usage',
      data: { inputTokens: 100, outputTokens: 10, lastRequestTokens: 100 },
      scope: 'turn',
    });
  });

  it('maps file changes and declined commands', () => {
    const edit = codexAdapter.parseEvent(
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'fc1',
          type: 'file_change',
          status: 'completed',
          changes: [{ path: 'a.ts', kind: 'update' }],
        },
      }),
    );
    expect(edit).toEqual([
      { type: 'tool_use', id: 'fc1', name: 'Edit', input: { paths: ['a.ts'] } },
      { type: 'tool_result', id: 'fc1', content: 'a.ts', isError: false },
    ]);
    const declined = codexAdapter.parseEvent(
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'cmd1', type: 'command_execution', status: 'declined', command: 'rm -rf /' },
      }),
    );
    expect(declined).toEqual([
      { type: 'tool_use', id: 'cmd1', name: 'Bash', input: { command: 'rm -rf /' } },
      { type: 'tool_result', id: 'cmd1', content: undefined, isError: true },
    ]);
    expect(
      codexAdapter.parseEvent(
        JSON.stringify({
          type: 'item.completed',
          item: { id: 'r1', type: 'reasoning', text: 'checking auth' },
        }),
      ),
    ).toEqual({ type: 'thinking', data: 'checking auth' });
  });

  it('does not treat Codex cached_input_tokens as extra input', () => {
    const event = codexAdapter.parseEvent(
      JSON.stringify({
        type: 'turn.completed',
        usage: {
          input_tokens: 18424,
          cached_input_tokens: 11008,
          output_tokens: 26,
        },
      }),
    );
    expect(event).toEqual({
      type: 'usage',
      data: { inputTokens: 7416, outputTokens: 26, cacheReadTokens: 11008 },
      scope: 'turn',
    });
  });

  it('extracts agent_message text from item.completed', () => {
    const event = codexAdapter.parseEvent(
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_1', type: 'agent_message', text: 'hello' },
      }),
    );
    expect(event).toEqual({ type: 'stdout', data: 'hello' });
  });

  it('maps mcp_tool_call present_artifact to tool_use/tool_result', () => {
    const html = '<!DOCTYPE html><html><body><h1>Doc</h1></body></html>';
    const payload = JSON.stringify({
      ok: true,
      artifact_id: 'a1',
      title: 'Doc',
      type: 'html',
      content: html,
    });
    expect(
      codexAdapter.parseEvent(
        JSON.stringify({
          type: 'item.started',
          item: {
            id: 'item_5',
            type: 'mcp_tool_call',
            server: 'sideboard',
            tool: 'present_artifact',
            arguments: { title: 'Doc', type: 'html', content: html, artifact_id: 'a1' },
            status: 'in_progress',
          },
        }),
      ),
    ).toEqual({
      type: 'tool_use',
      id: 'item_5',
      name: 'mcp__sideboard__present_artifact',
      input: { title: 'Doc', type: 'html', content: html, artifact_id: 'a1' },
    });

    expect(
      codexAdapter.parseEvent(
        JSON.stringify({
          type: 'item.completed',
          item: {
            id: 'item_5',
            type: 'mcp_tool_call',
            server: 'sideboard',
            tool: 'present_artifact',
            arguments: { title: 'Doc', type: 'html', content: html, artifact_id: 'a1' },
            result: { content: [{ type: 'text', text: payload }], structured_content: null },
            error: null,
            status: 'completed',
          },
        }),
      ),
    ).toEqual([
      {
        type: 'tool_use',
        id: 'item_5',
        name: 'mcp__sideboard__present_artifact',
        input: { title: 'Doc', type: 'html', content: html, artifact_id: 'a1' },
      },
      {
        type: 'tool_result',
        id: 'item_5',
        content: payload,
        isError: false,
      },
    ]);
  });

  it('extracts session_id from thread.started', () => {
    const event = codexAdapter.parseEvent(
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-123' }),
    );
    expect(event).toEqual({ type: 'session_id', data: 'thread-123' });
  });

  it('tails in-progress command_execution aggregated_output', () => {
    expect(
      codexAdapter.parseEvent(
        JSON.stringify({
          type: 'item.updated',
          item: {
            id: 'item_cmd',
            type: 'command_execution',
            command: 'pnpm build',
            status: 'in_progress',
            aggregated_output: 'vite v6 building…\n',
          },
        }),
      ),
    ).toEqual([
      {
        type: 'tool_use',
        id: 'item_cmd',
        name: 'Bash',
        input: { command: 'pnpm build' },
      },
      {
        type: 'tool_result',
        id: 'item_cmd',
        content: 'vite v6 building…\n',
        partial: true,
      },
    ]);
  });

  it('does not steal session_id from item.started collab children', () => {
    expect(
      codexAdapter.parseEvent(
        JSON.stringify({
          type: 'item.started',
          thread_id: 'thread-child',
          item: { id: 'item_unknown', type: 'unknown_collab', status: 'in_progress' },
        }),
      ),
    ).toBeNull();
  });

  it('maps turn.failed to stderr with nested error message', () => {
    const event = codexAdapter.parseEvent(
      JSON.stringify({
        type: 'turn.failed',
        error: { message: 'Invalid User API Key' },
      }),
    );
    expect(event).toEqual({ type: 'stderr', data: 'Invalid User API Key' });
  });

  it('maps type=error to stderr and ignores Reconnecting notices', () => {
    expect(
      codexAdapter.parseEvent(
        JSON.stringify({ type: 'error', message: 'quota exceeded for org' }),
      ),
    ).toEqual({ type: 'stderr', data: 'quota exceeded for org' });
    expect(
      codexAdapter.parseEvent(JSON.stringify({ type: 'error', message: 'Reconnecting...' })),
    ).toBeNull();
  });

  it('maps failed items to stderr', () => {
    expect(
      codexAdapter.parseEvent(
        JSON.stringify({
          type: 'item.completed',
          item: { type: 'command_execution', status: 'failed', message: 'exit 127' },
        }),
      ),
    ).toEqual({ type: 'stderr', data: 'exit 127' });
  });

  it('maps collab spawn_agent as a subagent tool card', () => {
    expect(
      codexAdapter.parseEvent(
        JSON.stringify({
          type: 'item.started',
          item: {
            id: 'item_spawn',
            type: 'collab_tool_call',
            tool: 'spawn_agent',
            status: 'in_progress',
            prompt: 'Review the auth module',
          },
        }),
      ),
    ).toEqual({
      type: 'tool_use',
      id: 'item_spawn',
      name: 'spawn_agent',
      input: { prompt: 'Review the auth module' },
    });

    expect(
      codexAdapter.parseEvent(
        JSON.stringify({
          type: 'item.completed',
          item: {
            id: 'item_spawn',
            type: 'collab_tool_call',
            tool: 'spawn_agent',
            status: 'completed',
            prompt: 'Review the auth module',
            agents_states: {
              t_child: { status: 'completed', message: 'Looks fine.' },
            },
          },
        }),
      ),
    ).toEqual([
      {
        type: 'tool_use',
        id: 'item_spawn',
        name: 'spawn_agent',
        input: { prompt: 'Review the auth module' },
      },
      { type: 'stdout', data: 'Looks fine.', parentId: 'item_spawn' },
      { type: 'tool_result', id: 'item_spawn', content: 'Looks fine.', isError: false },
    ]);
  });

  it('does not dump unknown JSON into stdout', () => {
    expect(codexAdapter.parseEvent(JSON.stringify({ type: 'mystery', foo: 1 }))).toBeNull();
  });
});
