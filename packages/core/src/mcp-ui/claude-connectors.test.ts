import { afterEach, describe, expect, it } from 'vitest';
import {
  claudeAiConnectorEntries,
  claudeAiConnectorNameForId,
  claudeAiConnectorServerName,
  listClaudeAiConnectors,
  parseClaudeAiConnectorList,
  resetClaudeAiConnectorsForTests,
} from './claude-connectors.js';
import { matchClaudeMcpTool, parseMcpServerLaunch } from './meta.js';

describe('claude.ai connectors', () => {
  afterEach(() => resetClaudeAiConnectorsForTests());

  it('names servers the way Claude Code prefixes their tools', () => {
    expect(claudeAiConnectorServerName('Scholar MCP')).toBe('claude_ai_Scholar_MCP');
    expect(claudeAiConnectorServerName('Google Drive')).toBe('claude_ai_Google_Drive');
    const entries = claudeAiConnectorEntries([{ id: 'mcpsrv_01abc', displayName: 'Scholar MCP' }]);
    expect(matchClaudeMcpTool('mcp__claude_ai_Scholar_MCP__get_next_step', Object.keys(entries))).toEqual({
      server: 'claude_ai_Scholar_MCP',
      tool: 'get_next_step',
    });
    expect(parseMcpServerLaunch(entries.claude_ai_Scholar_MCP!)).toEqual({
      kind: 'claudeai',
      id: 'mcpsrv_01abc',
    });
    // Full Claude Code `claudeai-proxy` shape, valid as raw `--mcp-config`.
    expect(entries.claude_ai_Scholar_MCP).toEqual({
      type: 'claudeai-proxy',
      id: 'mcpsrv_01abc',
      url: 'https://mcp-proxy.anthropic.com/v1/mcp/mcpsrv_01abc',
      displayName: 'Scholar MCP',
    });
  });

  it('drops ineligible rows and ids that are not path-safe', () => {
    expect(
      parseClaudeAiConnectorList({
        data: [
          { id: 'mcpsrv_1', display_name: 'Scholar MCP' },
          { id: 'mcpsrv_2', display_name: 'Slack', eligible: false },
          { id: '../x', display_name: 'Bad' },
          { id: 'mcpsrv_3', display_name: '' },
        ],
      }),
    ).toEqual([{ id: 'mcpsrv_1', displayName: 'Scholar MCP' }]);
    expect(parseMcpServerLaunch({ type: 'claudeai-proxy', id: '../x' })).toBeNull();
  });

  it('puts primary installs first and finds the server name by id', () => {
    const list = parseClaudeAiConnectorList([
      { id: 'mcpsrv_extra', display_name: 'PostHog', additional_install: true },
      { id: 'mcpsrv_main', displayName: 'PostHog' },
    ]);
    expect(list.map((c) => c.id)).toEqual(['mcpsrv_main', 'mcpsrv_extra']);
    expect(claudeAiConnectorNameForId(list, 'mcpsrv_main')).toBe('claude_ai_PostHog');
    expect(claudeAiConnectorNameForId(list, 'mcpsrv_extra')).toBeNull();
  });

  it('lists with the Claude login and returns empty without one', async () => {
    const seen: Array<Record<string, string> | undefined> = [];
    const signals: Array<AbortSignal | undefined> = [];
    const list = await listClaudeAiConnectors({
      readToken: async () => 'tok',
      fetch: async (_url, init) => {
        seen.push(init?.headers);
        signals.push(init?.signal);
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'mcpsrv_1', display_name: 'Scholar MCP' }] }) };
      },
    });
    expect(list).toEqual([{ id: 'mcpsrv_1', displayName: 'Scholar MCP' }]);
    expect(seen[0]?.authorization).toBe('Bearer tok');
    expect(seen[0]?.['anthropic-beta']).toBe('mcp-servers-2025-12-04');
    expect(signals[0]).toBeInstanceOf(AbortSignal);

    resetClaudeAiConnectorsForTests();
    expect(await listClaudeAiConnectors({ readToken: async () => null })).toEqual([]);
  });

  it('refetches a cached list older than maxAgeMs', async () => {
    let calls = 0;
    const opts = {
      readToken: async () => 'tok',
      fetch: async () => {
        calls += 1;
        return { ok: true, status: 200, json: async () => ({ data: [] }) };
      },
    };
    await listClaudeAiConnectors({ ...opts, now: 0 });
    await listClaudeAiConnectors({ ...opts, now: 40_000 });
    expect(calls).toBe(1);
    await listClaudeAiConnectors({ ...opts, now: 40_000, maxAgeMs: 30_000 });
    expect(calls).toBe(2);
    await listClaudeAiConnectors({ ...opts, now: 50_000, maxAgeMs: 30_000 });
    expect(calls).toBe(2);
  });
});
