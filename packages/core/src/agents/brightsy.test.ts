import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adjustBrightsyTurnExit, brightsyAdapter } from './brightsy.js';
import type { BrightsyTurnRequest } from './brightsy-loop.js';
import type { Thread } from '../types/thread.js';
import { decodeBrightsyTarget, encodeBrightsyTarget } from './brightsy-targets.js';

const baseThread = {
  id: 't1',
  agent: 'brightsy' as const,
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

describe('decodeBrightsyTarget / encodeBrightsyTarget', () => {
  it('defaults null to the platform default agent', () => {
    expect(decodeBrightsyTarget(null)).toEqual({ type: 'agent', id: 'default' });
    expect(decodeBrightsyTarget(undefined)).toEqual({ type: 'agent', id: 'default' });
  });

  it('round-trips agent and model encodings', () => {
    expect(decodeBrightsyTarget(encodeBrightsyTarget('agent', 'abc'))).toEqual({
      type: 'agent',
      id: 'abc',
    });
    expect(decodeBrightsyTarget(encodeBrightsyTarget('model', 'claude_sonnet_latest'))).toEqual({
      type: 'model',
      id: 'claude_sonnet_latest',
    });
  });

  it('round-trips team-scoped encodings', () => {
    expect(
      decodeBrightsyTarget(
        encodeBrightsyTarget('agent', 'abc', 'acc-1'),
      ),
    ).toEqual({ type: 'agent', id: 'abc', accountId: 'acc-1' });
    expect(
      decodeBrightsyTarget(
        encodeBrightsyTarget('model', 'claude_sonnet_latest', 'acc-2'),
      ),
    ).toEqual({
      type: 'model',
      id: 'claude_sonnet_latest',
      accountId: 'acc-2',
    });
  });

  it('treats bare model slugs as models and UUIDs as agents', () => {
    expect(decodeBrightsyTarget('claude_sonnet_latest')).toEqual({
      type: 'model',
      id: 'claude_sonnet_latest',
    });
    expect(decodeBrightsyTarget('9eace707-acb5-457b-b2fd-4a6e9807e7ad')).toEqual({
      type: 'agent',
      id: '9eace707-acb5-457b-b2fd-4a6e9807e7ad',
    });
  });
});

describe('brightsyAdapter.buildTurn', () => {
  let home = '';
  const saved = { config: process.env.BRIGHTSY_CONFIG, data: process.env.SIDEBOARD_APP_DATA };
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'sb-brightsy-turn-'));
    process.env.SIDEBOARD_APP_DATA = join(home, 'data');
    process.env.BRIGHTSY_CONFIG = join(home, 'config.json');
    writeFileSync(
      process.env.BRIGHTSY_CONFIG,
      JSON.stringify({ access_token: 'token-1', account_id: 'acc-1', endpoint: 'https://brightsy.test' }),
    );
  });
  afterAll(() => {
    if (saved.config === undefined) delete process.env.BRIGHTSY_CONFIG;
    else process.env.BRIGHTSY_CONFIG = saved.config;
    if (saved.data === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = saved.data;
    rmSync(home, { recursive: true, force: true });
  });

  async function build(patch: Partial<Thread>, input: { cachedPrefix?: string; prompt: string }) {
    const cmd = await brightsyAdapter.buildTurn({ ...baseThread, ...patch } as unknown as Thread, input);
    cmd.onExit?.();
    return { cmd, req: JSON.parse(cmd.stdin ?? '') as BrightsyTurnRequest };
  }

  it('starts the runner with the request, history and login on stdin', async () => {
    const { cmd, req } = await build({}, { cachedPrefix: 'seed', prompt: 'do thing' });
    expect(cmd.args.join(' ')).toContain('brightsy-runner');
    expect(cmd.args.join(' ')).not.toContain('token-1');
    expect(req).toMatchObject({
      prompt: 'do thing',
      instructions: 'seed',
      agentId: 'default',
      accountId: 'acc-1',
      accessToken: 'token-1',
      endpoint: 'https://brightsy.test',
      cwd: '/tmp/wt',
      planMode: false,
      permissionMode: 'acceptEdits',
    });
    expect(req.mcpServers.map((s) => s.name)).toContain('sideboard');
  });

  it('carries planMode and full autonomy to the runner', async () => {
    const plan = await build({ planMode: true }, { prompt: 'plan feature' });
    expect(plan.req).toMatchObject({ planMode: true, permissionMode: 'plan' });
    const full = await build({ autonomy: 'full' }, { prompt: 'go' });
    expect(full.req.permissionMode).toBe('bypassPermissions');
  });

  it('passes agent targets as the agent id', async () => {
    const { req } = await build({ model: encodeBrightsyTarget('agent', 'agent-123') }, { prompt: 'hi' });
    expect(req.agentId).toBe('agent-123');
    expect(req.modelId).toBeUndefined();
  });

  it('passes model targets as a model of the default agent', async () => {
    const { req } = await build(
      { model: encodeBrightsyTarget('model', 'claude_sonnet_latest') },
      { prompt: 'hi' },
    );
    expect(req).toMatchObject({ agentId: 'default', modelId: 'claude_sonnet_latest' });
  });

  it('refuses a chat whose team is not connected', async () => {
    await expect(
      build({ model: encodeBrightsyTarget('agent', 'agent-123', 'other-team') }, { prompt: 'hi' }),
    ).rejects.toThrow(/not connected/);
  });
});

describe('brightsyAdapter.parseEvent', () => {
  it('maps text events to stdout', () => {
    const event = brightsyAdapter.parseEvent(JSON.stringify({ type: 'text', text: 'pong' }));
    expect(event).toEqual({ type: 'stdout', data: 'pong' });
  });

  it('treats the empty-completion fallback as a failed turn, not an answer', () => {
    const msg = 'I did not receive a valid model response. Please try again.';
    expect(brightsyAdapter.parseEvent(JSON.stringify({ type: 'text', text: msg }))).toEqual([
      { type: 'stderr', data: msg },
      { type: 'stdout', data: `Error: ${msg}` },
    ]);
    expect(adjustBrightsyTurnExit(0, `Error: ${msg}`)).toBe(2);
    expect(adjustBrightsyTurnExit(0, 'Here are your records.')).toBe(0);
    expect(adjustBrightsyTurnExit(1, msg)).toBe(1);
    expect(
      adjustBrightsyTurnExit(
        0,
        `The CLI printed ${msg} after the records loaded.`,
      ),
    ).toBe(0);
    expect(
      brightsyAdapter.parseEvent(
        JSON.stringify({
          type: 'text',
          text: `The CLI printed ${msg} after the records loaded.`,
        }),
      ),
    ).toEqual({
      type: 'stdout',
      data: `The CLI printed ${msg} after the records loaded.`,
    });
  });

  it('maps error events to stderr and stdout (so the UI shows them)', () => {
    const event = brightsyAdapter.parseEvent(
      JSON.stringify({ type: 'error', error: 'Not logged in' }),
    );
    expect(event).toEqual([
      { type: 'stderr', data: 'Not logged in' },
      { type: 'stdout', data: 'Error: Not logged in' },
    ]);
  });

  it('maps nested error objects to a readable message', () => {
    expect(
      brightsyAdapter.parseEvent(
        JSON.stringify({ type: 'error', error: { message: 'Invalid API key' } }),
      ),
    ).toEqual([
      { type: 'stderr', data: 'Invalid API key' },
      { type: 'stdout', data: 'Error: Invalid API key' },
    ]);
  });

  it('extracts token usage', () => {
    const event = brightsyAdapter.parseEvent(
      JSON.stringify({
        type: 'usage',
        usage: {
          prompt_tokens: 19618,
          prompt_tokens_details: { cached_tokens: 100 },
          completion_tokens: 29,
          cost: 0.0042,
        },
      }),
    );
    expect(event).toEqual({
      type: 'usage',
      data: { inputTokens: 19518, outputTokens: 29, cacheReadTokens: 100, costUsd: 0.0042 },
    });
  });

  it('maps tool_use / tool_result NDJSON to agent events', () => {
    expect(
      brightsyAdapter.parseEvent(
        JSON.stringify({
          type: 'tool_use',
          id: 'get_record_types_0',
          name: 'get_record_types',
          input: {},
        }),
      ),
    ).toEqual({
      type: 'tool_use',
      id: 'get_record_types_0',
      name: 'get_record_types',
      input: {},
    });
    expect(
      brightsyAdapter.parseEvent(
        JSON.stringify({
          type: 'tool_result',
          id: 'get_record_types_0',
          content: '{"ok":true}',
        }),
      ),
    ).toEqual({
      type: 'tool_result',
      id: 'get_record_types_0',
      content: '{"ok":true}',
      isError: false,
    });
  });

  it('maps legacy tool events to tool_result', () => {
    expect(
      brightsyAdapter.parseEvent(
        JSON.stringify({ type: 'tool', tool_call_id: 'x', content: 'out' }),
      ),
    ).toEqual({
      type: 'tool_result',
      id: 'x',
      content: 'out',
      isError: false,
    });
  });

  it('maps thinking events', () => {
    expect(
      brightsyAdapter.parseEvent(JSON.stringify({ type: 'thinking', text: 'hmm' })),
    ).toEqual({ type: 'thinking', data: 'hmm' });
  });

  it('ignores done events', () => {
    expect(brightsyAdapter.parseEvent(JSON.stringify({ type: 'done' }))).toBeNull();
  });

  it('falls back to stdout for non-JSON lines', () => {
    expect(brightsyAdapter.parseEvent('plain text')).toEqual({
      type: 'stdout',
      data: 'plain text',
    });
  });
});

describe('brightsyAdapter.resolveSessionId', () => {
  it('always returns null so Sideboard seeds each turn from history', async () => {
    await expect(brightsyAdapter.resolveSessionId('/tmp/wt', 'cached')).resolves.toBeNull();
  });
});
