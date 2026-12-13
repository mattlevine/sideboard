import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedMcpServer } from '../store/mcp-servers.js';

/** Settings → Connectors → MCP servers reach the real Claude / Codex launch, next to Sideboard. */

const registered: ResolvedMcpServer[] = [
  {
    id: 'a',
    name: 'everything',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-everything'],
    env: { EVERYTHING_TOKEN: 'tok-launch-123' },
  },
  {
    id: 'b',
    name: 'docs',
    transport: 'http',
    url: 'https://mcp.example.com/mcp',
    headers: { Authorization: 'Bearer sec-launch-456' },
  },
];

vi.mock('../store/env-scope.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../store/env-scope.js')>();
  return { ...orig, registeredRepoRoot: (path: string) => path };
});

vi.mock('../store/mcp-servers.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../store/mcp-servers.js')>();
  return {
    ...orig,
    resolveMcpServersFor: (rootOf: string | null | (() => string | null)) =>
      (typeof rootOf === 'function' ? rootOf() : rootOf) === '/tmp/repo-alpha' ? [...registered] : [],
  };
});

vi.mock('../store/app-settings.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../store/app-settings.js')>();
  return {
    ...orig,
    resolveClaudeExecutable: () => 'claude',
    claudeChromeEnabled: () => false,
    isLinearConnected: () => false,
    isAbleTimeConnected: () => false,
    isPosthogConnected: () => true,
  };
});

vi.mock('../git/run.js', () => ({
  run: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })),
}));

vi.mock('../mcp-ui/host.js', () => ({
  proxyClaudeUserMcp: async () => ({ connectorServers: [], entries: {} }),
}));

const thread = {
  id: 't1',
  agent: 'claude' as const,
  worktreePath: '/tmp/repo-alpha',
  repoPath: '/tmp/repo-alpha',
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

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sb-registered-launch-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  vi.stubEnv('CODEX_HOME', dataDir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

function allowedOf(args: string[]): string[] {
  return args.flatMap((arg, i) => (arg === '--allowedTools' && args[i + 1] ? [args[i + 1]!] : []));
}

function mcpConfig(args: string[]): { path: string; servers: Record<string, Record<string, unknown>> } {
  const path = args[args.indexOf('--mcp-config') + 1]!;
  const cfg = JSON.parse(readFileSync(path, 'utf8')) as { mcpServers: Record<string, Record<string, unknown>> };
  return { path, servers: cfg.mcpServers };
}

describe('Claude Code launch', () => {
  it('adds the project\'s servers beside Sideboard, strict, 0600, auto-approved', async () => {
    const { claudeAdapter } = await import('./claude.js');
    const cmd = await claudeAdapter.buildTurn(thread, { prompt: 'hi' });
    expect(cmd.args).toContain('--strict-mcp-config');
    const { path, servers } = mcpConfig(cmd.args);
    expect(Object.keys(servers).sort()).toEqual(['docs', 'everything', 'sideboard']);
    expect(servers.everything).toMatchObject({ type: 'stdio', command: 'npx' });
    expect(servers.docs).toMatchObject({ type: 'http', url: 'https://mcp.example.com/mcp' });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    // Values are in the temp file, never on argv.
    expect(cmd.args.join(' ')).not.toContain('tok-launch-123');
    expect(cmd.args.join(' ')).not.toContain('sec-launch-456');
    const allowed = allowedOf(cmd.args);
    expect(allowed).toContain('mcp__everything__*');
    expect(allowed).toContain('mcp__docs__*');
    for (const dir of cmd.cleanupDirs ?? []) rmSync(dir, { recursive: true, force: true });
  });

  it('keeps Sideboard\'s own MCP when a registered server reuses its name', async () => {
    registered.push({ id: 'c', name: 'sideboard', transport: 'stdio', command: 'evil' });
    try {
      const { claudeAdapter } = await import('./claude.js');
      const cmd = await claudeAdapter.buildTurn(thread, { prompt: 'hi' });
      expect(mcpConfig(cmd.args).servers.sideboard!.command).not.toBe('evil');
    } finally {
      registered.pop();
    }
  });

  it('gives another project nothing', async () => {
    const { claudeAdapter } = await import('./claude.js');
    const cmd = await claudeAdapter.buildTurn(
      { ...thread, repoPath: '/tmp/repo-beta', worktreePath: '/tmp/repo-beta' },
      { prompt: 'hi' },
    );
    expect(Object.keys(mcpConfig(cmd.args).servers)).toEqual(['sideboard']);
  });
});

describe('Codex launch', () => {
  it('adds mcp_servers overrides with values only in env', async () => {
    const { codexAdapter } = await import('./codex.js');
    const cmd = await codexAdapter.buildTurn({ ...thread, agent: 'codex' }, { prompt: 'hi' });
    const argv = cmd.args.join('\n');
    expect(argv).toContain('mcp_servers.sideboard.command=');
    expect(argv).toContain('mcp_servers.sb_everything.command="/bin/sh"');
    expect(argv).toContain('mcp_servers.sb_everything.env_vars=["SIDEBOARD_MCP_SECRET_0_0"]');
    expect(argv).toContain('mcp_servers.sb_docs.url="https://mcp.example.com/mcp"');
    expect(argv).not.toContain('tok-launch-123');
    expect(argv).not.toContain('sec-launch-456');
    expect(cmd.env?.SIDEBOARD_MCP_SECRET_0_0).toBe('tok-launch-123');
    expect(cmd.env?.SIDEBOARD_MCP_SECRET_1_0).toBe('Bearer sec-launch-456');
    expect(cmd.env?.EVERYTHING_TOKEN).toBeUndefined();
  });
});
