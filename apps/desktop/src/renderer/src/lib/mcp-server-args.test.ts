import { describe, expect, it } from 'vitest';
import { joinMcpArgs, mcpStatusLabel, splitMcpArgs } from './mcp-server-args';

describe('MCP server arguments field', () => {
  it('splits on whitespace and keeps quoted groups', () => {
    expect(splitMcpArgs('-y @modelcontextprotocol/server-everything')).toEqual([
      '-y',
      '@modelcontextprotocol/server-everything',
    ]);
    expect(splitMcpArgs(`--dir "/Users/me/My Docs" --flag '' x`)).toEqual([
      '--dir',
      '/Users/me/My Docs',
      '--flag',
      '',
      'x',
    ]);
    expect(splitMcpArgs('   ')).toEqual([]);
  });

  it('round-trips a saved list', () => {
    const args = ['--dir', '/Users/me/My Docs', '', 'plain'];
    expect(splitMcpArgs(joinMcpArgs(args))).toEqual(args);
  });

  it('labels a status', () => {
    expect(mcpStatusLabel(undefined)).toBe('Not tested');
    expect(mcpStatusLabel({ state: 'connected', tools: 1 })).toBe('Connected · 1 tool');
    expect(mcpStatusLabel({ state: 'connected', tools: 13 })).toBe('Connected · 13 tools');
    expect(mcpStatusLabel({ state: 'needs-auth' })).toBe('Needs sign-in');
  });
});
