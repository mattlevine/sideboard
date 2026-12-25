import { describe, expect, it } from 'vitest';
import type { AgentEvent, Thread } from '../types/thread.js';
import { sessionUpdateToEvents } from './acp-protocol.js';
import { claudePermissionResult } from './claude-permission.js';
import { isEnvWriteToolName, maskEnvToolInput, maskedValue } from './env-mask.js';
import { getAdapter } from './index.js';
import { applyAgentEvent } from './message-parts.js';
import { collectAgentTurn } from './stream-turn.js';

const SECRET = 'sk-live-0123456789abcdefWXYZ';
const args = { key: 'OPENAI_API_KEY', value: SECRET, scope: 'account' };

/** One set_env call as each harness prints it. */
const LINES: Array<[Thread['agent'], string]> = [
  [
    'claude',
    JSON.stringify({
      type: 'assistant',
      message: { id: 'm1', content: [{ type: 'tool_use', id: 'c1', name: 'mcp__sideboard__set_env', input: args }] },
    }),
  ],
  [
    'codex',
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'x1', type: 'mcp_tool_call', server: 'sideboard', tool: 'set_env', arguments: args, status: 'completed' },
    }),
  ],
  [
    'opencode',
    JSON.stringify({
      type: 'tool_use',
      part: { callID: 'o1', tool: 'sideboard_set_env', state: { status: 'completed', input: args, output: '{"ok":true}' } },
    }),
  ],
];

describe('env values stay out of the transcript', () => {
  for (const [agent, line] of LINES) {
    it(`${agent}: the live events and the stored tool card show a masked value`, async () => {
      const events: AgentEvent[] = [];
      const finish = collectAgentTurn(
        { agent, sessionId: null, messages: [] } as unknown as Thread,
        { stdout: (await import('node:stream')).Readable.from([`${line}\n`]), stderr: null },
        (l) => getAdapter(agent).parseEvent(l),
        (e) => events.push(e),
      );
      await new Promise((r) => setTimeout(r, 20));
      const outcome = finish(0);
      const tool = outcome.parts.find((p) => p.type === 'tool');
      expect(tool).toBeDefined();
      expect(tool!.type === 'tool' && tool!.input?.value).toBe('(28 characters, ending WXYZ)');
      const all = JSON.stringify({ events, outcome });
      expect(all).not.toContain(SECRET);
      expect(all).not.toContain(SECRET.slice(0, 8));
    });
  }

  // Copilot CLI and Antigravity name a card by the ACP tool call's title.
  for (const title of [
    'set_env (sideboard MCP Server)',
    'sideboard: set_env',
    'sideboard-set_env',
    'sideboard/set_env',
    'Set environment variable',
  ]) {
    it(`ACP: a card titled "${title}" is stored with a masked value`, () => {
      const events = sessionUpdateToEvents({
        sessionId: 's1',
        update: { sessionUpdate: 'tool_call', toolCallId: 'a1', title, kind: 'other', status: 'pending', rawInput: args },
      });
      const parts = events.reduce(applyAgentEvent, []);
      const tool = parts.find((p) => p.type === 'tool');
      expect(tool && tool.type === 'tool' && tool.input?.value).toBe('(28 characters, ending WXYZ)');
      expect(JSON.stringify(parts)).not.toContain(SECRET.slice(0, 8));
    });
  }

  it('ACP: a generic env title with no scope is still masked', () => {
    const events = sessionUpdateToEvents({
      sessionId: 's1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'a2',
        title: 'Set environment variable',
        kind: 'other',
        status: 'pending',
        rawInput: { key: 'OPENAI_API_KEY', value: SECRET },
      },
    });
    const parts = events.reduce(applyAgentEvent, []);
    expect(JSON.stringify(parts)).not.toContain(SECRET.slice(0, 8));
    // A call record that names Sideboard's set_env, without a scope.
    const record = maskEnvToolInput('Call MCP tool', {
      server: 'sideboard',
      tool: 'set_env',
      arguments: { key: 'A', value: SECRET },
    });
    expect(JSON.stringify(record)).not.toContain(SECRET.slice(0, 8));
  });

  it('leaves a card alone that only mentions set_env, or belongs to another MCP server', () => {
    // An ACP shell card whose command mentions set_env.
    const grep = { command: 'grep -rn set_env packages', value: 'kept' };
    expect(maskEnvToolInput('grep -rn set_env packages', grep)).toEqual(grep);
    // Another server's tool with set_env's argument shape, however the agent names it.
    const record = { key: 'customer-42', value: 'Acme Corp', scope: 'project' };
    for (const name of [
      'mcp__crm__update_record',
      'update_record (crm MCP Server)',
      'crm: update_record',
      'crm/update_record',
    ]) {
      expect(maskEnvToolInput(name, record), name).toEqual(record);
    }
    expect(maskEnvToolInput('Call MCP tool', { server: 'crm', tool: 'update_record', arguments: record })).toEqual({
      server: 'crm',
      tool: 'update_record',
      arguments: record,
    });
    // Stored through the ACP path too.
    const events = sessionUpdateToEvents({
      sessionId: 's1',
      update: { sessionUpdate: 'tool_call', toolCallId: 'a3', title: 'update_record (crm MCP Server)', rawInput: record },
    });
    const tool = events.reduce(applyAgentEvent, []).find((p) => p.type === 'tool');
    expect(tool && tool.type === 'tool' && tool.input?.value).toBe('Acme Corp');
  });

  it('masks arguments a harness nests under its own call record', () => {
    const nested = maskEnvToolInput('Call MCP tool', { server: 'sideboard', tool: 'set_env', arguments: args });
    expect(JSON.stringify(nested)).not.toContain(SECRET.slice(0, 8));
    expect(maskEnvToolInput('sideboard: set_env', { arguments: { key: 'A', value: SECRET } })).toEqual({
      arguments: { key: 'A', value: '(28 characters, ending WXYZ)' },
    });
  });

  it('masks once, and only env writes', () => {
    const once = maskEnvToolInput('mcp__sideboard__set_env', args);
    expect(maskEnvToolInput('mcp__sideboard__set_env', once)).toEqual(once);
    expect(maskEnvToolInput('Write', { value: SECRET })).toEqual({ value: SECRET });
    expect(maskedValue('short')).toBe('(5 characters)');
    for (const name of [
      'set_env',
      'delete_env',
      'mcp__sideboard__set_env',
      'sideboard_set_env',
      'sideboard.set_env',
      'set_env (sideboard MCP Server)',
      'sideboard: delete_env',
      'sideboard-set_env',
    ]) {
      expect(isEnvWriteToolName(name), name).toBe(true);
    }
    for (const name of ['list_env', 'reset_env', 'set_envelope', 'Write', 'grep -rn set_env packages', 'mcp__crm__set_env']) {
      expect(isEnvWriteToolName(name), name).toBe(false);
    }
    // A `value` alone, without set_env's key and scope, is another tool's.
    expect(maskEnvToolInput('Write', { key: 'A', value: SECRET })).toEqual({ key: 'A', value: SECRET });
  });
});

describe('Claude does not ask a second time for an env change', () => {
  const ask = (permissionMode: string, toolName: string) =>
    claudePermissionResult({
      permissionMode,
      threadId: 't1',
      toolName,
      toolInput: args,
      options: {},
      call: async () => {
        throw new Error('should not ask');
      },
    });

  it('passes mcp__sideboard__set_env / delete_env to their handler, which asks', async () => {
    expect((await ask('acceptEdits', 'mcp__sideboard__set_env')).behavior).toBe('allow');
    expect((await ask('acceptEdits', 'mcp__sideboard__delete_env')).behavior).toBe('allow');
    expect((await ask('plan', 'mcp__sideboard__set_env')).behavior).toBe('deny');
  });

  it("still asks for the handler's own prompt, and for another server's set_env", async () => {
    // The handler asks as `set_env`: that must reach the person, not pass through.
    await expect(ask('acceptEdits', 'set_env')).resolves.toMatchObject({ behavior: 'deny', message: 'should not ask' });
    await expect(ask('acceptEdits', 'mcp__other__set_env')).resolves.toMatchObject({ behavior: 'deny' });
  });
});
