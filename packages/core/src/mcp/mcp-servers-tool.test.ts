import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { saveMcpServer } from '../store/mcp-servers.js';
import { registerMcpServersTool } from './mcp-servers-tool.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sb-mcp-list-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', dir);
  vi.stubEnv('SIDEBOARD_SECRET_VAULT', 'plain');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function call(args: Record<string, unknown>): Promise<string> {
  const server = new McpServer({ name: 't', version: '0' });
  registerMcpServersTool(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'c', version: '0' });
  await client.connect(b);
  const result = await client.callTool({ name: 'list_mcp_servers', arguments: args });
  await client.close();
  return (result.content as Array<{ text?: string }>).map((c) => c.text ?? '').join('\n');
}

describe('list_mcp_servers', () => {
  it('lists names, scope, and reach for a project, never values, commands, or URLs', async () => {
    const alpha = join(realpathSync(dir), 'alpha');
    const beta = join(realpathSync(dir), 'beta');
    for (const repo of [alpha, beta]) {
      mkdirSync(repo, { recursive: true });
      execFileSync('git', ['init', '-q', repo]);
    }
    writeFileSync(
      join(dir, 'workspaces.json'),
      JSON.stringify([
        { path: alpha, name: 'alpha', addedAt: '2026-12-01T00:00:00.000Z' },
        { path: beta, name: 'beta', addedAt: '2026-12-01T00:00:00.000Z' },
      ]),
    );
    saveMcpServer({
      name: 'everything',
      scope: { kind: 'all' },
      transport: 'stdio',
      command: 'npx',
      args: ['--api-key=argv-secret'],
      env: [{ key: 'TOKEN', value: 'env-secret' }],
    });
    saveMcpServer({
      name: 'alpha-docs',
      scope: { kind: 'project', repo: alpha },
      transport: 'http',
      url: 'https://mcp.example.com/mcp?key=url-secret',
      headers: [{ key: 'Authorization', value: 'Bearer header-secret' }],
    });
    const text = await call({ repoPath: beta });
    for (const secret of ['argv-secret', 'env-secret', 'url-secret', 'header-secret', 'npx']) {
      expect(text).not.toContain(secret);
    }
    const { servers } = JSON.parse(text) as {
      servers: Array<{ name: string; scope: unknown; reaches: boolean; status: unknown }>;
    };
    expect(servers).toEqual([
      expect.objectContaining({ name: 'everything', scope: 'All projects', reaches: true, status: 'not tested' }),
      expect.objectContaining({
        name: 'alpha-docs',
        scope: { project: 'alpha', repoPath: alpha },
        reaches: false,
      }),
    ]);
  });

  it('shows a remote server\'s sign-in state and expiry, never its tokens', async () => {
    const [server] = saveMcpServer({ name: 'docs', scope: { kind: 'all' }, transport: 'http', url: 'https://mcp.example.com/mcp' });
    const { writeMcpServerOAuth, markMcpServerNeedsSignIn } = await import('../store/mcp-servers-oauth.js');
    const expiresAt = Date.parse('2026-12-14T00:00:00.000Z');
    writeMcpServerOAuth(
      server!.id,
      { accessToken: 'at-secret', refreshToken: 'rt-secret', expiresAt, client: { client_id: 'c' }, authorizationServerUrl: 'https://as.example.com' },
      { url: 'https://mcp.example.com/mcp', version: null },
    );
    let text = await call({});
    expect(text).not.toContain('at-secret');
    expect(text).not.toContain('rt-secret');
    expect(JSON.parse(text).servers[0].signIn).toEqual({ state: 'connected', expiresAt: '2026-12-14T00:00:00.000Z' });
    const { listMcpServers } = await import('../store/mcp-servers.js');
    markMcpServerNeedsSignIn(server!.id, 'invalid_grant', listMcpServers()[0]!.oauth!.version);
    text = await call({});
    expect(JSON.parse(text).servers[0].signIn).toMatchObject({ state: 'needs-sign-in' });
  });

  it('refuses a repoPath that is not a Sideboard project', async () => {
    const text = await call({ repoPath: join(dir, 'nowhere') });
    expect(text).toMatch(/No folder at/);
  });
});
