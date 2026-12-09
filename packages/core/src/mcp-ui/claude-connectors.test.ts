import { afterEach, describe, expect, it } from 'vitest';
import {
  claudeAiConnectorEntries,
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

  it('lists with the Claude login and returns empty without one', async () => {
    const seen: Array<Record<string, string> | undefined> = [];
    const list = await listClaudeAiConnectors({
      readToken: async () => 'tok',
      fetch: async (_url, init) => {
        seen.push(init?.headers);
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'mcpsrv_1', display_name: 'Scholar MCP' }] }) };
      },
    });
    expect(list).toEqual([{ id: 'mcpsrv_1', displayName: 'Scholar MCP' }]);
    expect(seen[0]?.authorization).toBe('Bearer tok');
    expect(seen[0]?.['anthropic-beta']).toBe('mcp-servers-2025-12-04');

    resetClaudeAiConnectorsForTests();
    expect(await listClaudeAiConnectors({ readToken: async () => null })).toEqual([]);
  });
});
