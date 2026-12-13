import { describe, expect, it } from 'vitest';
import type { ResolvedMcpServer } from '../store/mcp-servers.js';
import {
  claudeRegisteredMcpEntries,
  codexRegisteredMcpLaunch,
  opencodeRegisteredMcp,
} from './registered-mcp.js';

const stdio: ResolvedMcpServer = {
  id: 'a',
  name: 'everything',
  transport: 'stdio',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-everything'],
  env: { EVERYTHING_TOKEN: 'tok-123', PATH: '/opt/bin:/usr/bin' },
};
const http: ResolvedMcpServer = {
  id: 'b',
  name: 'remote-docs',
  transport: 'http',
  url: 'https://mcp.example.com/mcp',
  headers: { Authorization: 'Bearer sec-456', 'X-Team': 'core' },
};

describe('claudeRegisteredMcpEntries', () => {
  it('writes stdio and http entries in Claude Code mcp.json shape', () => {
    expect(claudeRegisteredMcpEntries([stdio, http])).toEqual({
      everything: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-everything'],
        env: { EVERYTHING_TOKEN: 'tok-123', PATH: '/opt/bin:/usr/bin' },
      },
      'remote-docs': {
        type: 'http',
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'Bearer sec-456', 'X-Team': 'core' },
      },
    });
  });
});

describe('codexRegisteredMcpLaunch', () => {
  it('keeps every value off argv and passes it through env', () => {
    const { args, env } = codexRegisteredMcpLaunch([stdio, http]);
    const argv = args.join('\n');
    expect(argv).not.toContain('tok-123');
    expect(argv).not.toContain('sec-456');
    expect(argv).not.toContain('core"');
    expect(args).toContain('mcp_servers.everything.command="npx"');
    expect(args).toContain('mcp_servers.everything.args=["-y","@modelcontextprotocol/server-everything"]');
    expect(args).toContain('mcp_servers.everything.env_vars=["EVERYTHING_TOKEN"]');
    expect(env.EVERYTHING_TOKEN).toBe('tok-123');
    // Codex needs its own PATH; the server's PATH rides -c instead.
    expect(env.PATH).toBeUndefined();
    expect(args).toContain('mcp_servers.everything.env.PATH="/opt/bin:/usr/bin"');
    expect(args).toContain('mcp_servers.remote-docs.url="https://mcp.example.com/mcp"');
    expect(args).toContain(
      'mcp_servers.remote-docs.env_http_headers={ "Authorization" = "SIDEBOARD_MCP_REMOTE_DOCS_H0", "X-Team" = "SIDEBOARD_MCP_REMOTE_DOCS_H1" }',
    );
    expect(env.SIDEBOARD_MCP_REMOTE_DOCS_H0).toBe('Bearer sec-456');
    expect(env.SIDEBOARD_MCP_REMOTE_DOCS_H1).toBe('core');
    expect(args).toContain('mcp_servers.everything.default_tools_approval_mode="approve"');
  });

  it('never overrides a name an injected server already took', () => {
    const { args } = codexRegisteredMcpLaunch([{ ...stdio, name: 'sideboard' }], new Set(['sideboard']));
    expect(args).toEqual([]);
  });
});

describe('opencodeRegisteredMcp', () => {
  it('maps to OpenCode local / remote entries', () => {
    expect(opencodeRegisteredMcp([stdio, http])).toEqual({
      everything: {
        type: 'local',
        command: ['npx', '-y', '@modelcontextprotocol/server-everything'],
        enabled: true,
        environment: { EVERYTHING_TOKEN: 'tok-123', PATH: '/opt/bin:/usr/bin' },
      },
      'remote-docs': {
        type: 'remote',
        url: 'https://mcp.example.com/mcp',
        enabled: true,
        headers: { Authorization: 'Bearer sec-456', 'X-Team': 'core' },
      },
    });
  });
});
