import { describe, expect, it } from 'vitest';
import { argsForSave, joinMcpArgs, mcpSignInLabel, mcpStatusLabel, splitMcpArgs } from './mcp-server-args';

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

  it('round-trips a saved list losslessly, quotes included', () => {
    const args = ['--dir', '/Users/me/My Docs', '', 'plain', '{"a":1,"b":"x y"}', "it's", `both ' and "`];
    expect(splitMcpArgs(joinMcpArgs(args))).toEqual(args);
  });

  it('keeps a JSON argument exactly through a scope-only edit', () => {
    const saved = ['--config', '{"filters":["a b"],"limit":5}'];
    // The Arguments field was never touched: the stored array is saved as is.
    expect(argsForSave(saved, joinMcpArgs(saved), false)).toBe(saved);
    // Edited: the field text is split (and still round-trips).
    expect(argsForSave(saved, joinMcpArgs(saved), true)).toEqual(saved);
    expect(argsForSave(undefined, '-y pkg', false)).toEqual(['-y', 'pkg']);
  });

  it('labels a status', () => {
    expect(mcpStatusLabel(undefined)).toBe('Not tested');
    expect(mcpStatusLabel({ state: 'connected', tools: 1 })).toBe('Connected · 1 tool');
    expect(mcpStatusLabel({ state: 'connected', tools: 13 })).toBe('Connected · 13 tools');
    expect(mcpStatusLabel({ state: 'needs-auth' })).toBe('Needs sign-in');
    expect(mcpSignInLabel(undefined)).toBe('Not signed in');
    expect(mcpSignInLabel({ state: 'connected' })).toBe('Signed in');
    expect(mcpSignInLabel({ state: 'needs-auth' })).toBe('Sign-in expired');
  });
});
