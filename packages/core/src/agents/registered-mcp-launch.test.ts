import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedMcpServer } from '../store/mcp-servers.js';
import { closeRegisteredMcpProxy } from './registered-mcp-proxy.js';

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
afterEach(async () => {
  await closeRegisteredMcpProxy();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

/** Remote servers reach agents only through Sideboard's loopback proxy. */
const PROXY_URL = /^http:\/\/127\.0\.0\.1:\d+\/mcp\/b$/;

function allowedOf(args: string[]): string[] {
  return args.flatMap((arg, i) => (arg === '--allowedTools' && args[i + 1] ? [args[i + 1]!] : []));
}

/** Every `--mcp-config` file the turn passes, parsed. */
function mcpConfigs(args: string[]): Array<{ path: string; servers: Record<string, Record<string, unknown>> }> {
  return args.flatMap((a, i) => {
    if (a !== '--mcp-config') return [];
    const path = args[i + 1]!;
    const cfg = JSON.parse(readFileSync(path, 'utf8')) as { mcpServers: Record<string, Record<string, unknown>> };
    return [{ path, servers: cfg.mcpServers }];
  });
}

describe('Claude Code launch', () => {
  afterEach(() => rmSync('/tmp/repo-alpha/.context', { recursive: true, force: true }));

  it('passes registered servers as their own 0600 config of ${VAR} references, values in env only', async () => {
    const { claudeAdapter } = await import('./claude.js');
    const cmd = await claudeAdapter.buildTurn(thread, { prompt: 'hi' });
    expect(cmd.args).toContain('--strict-mcp-config');
    const [main, reg] = mcpConfigs(cmd.args);
    expect(Object.keys(main!.servers)).toEqual(['sideboard']);
    expect(reg!.path.startsWith('/tmp/repo-alpha/.context/.sideboard/mcp/')).toBe(true);
    expect(Object.keys(reg!.servers).sort()).toEqual(['docs', 'everything']);
    expect(reg!.servers.everything).toMatchObject({ type: 'stdio', command: 'npx' });
    expect(reg!.servers.docs).toMatchObject({ type: 'http', url: expect.stringMatching(PROXY_URL) });
    expect(statSync(reg!.path).mode & 0o777).toBe(0o600);
    // No value on argv or in either file; the referenced names carry them in env.
    for (const text of [cmd.args.join(' '), readFileSync(main!.path, 'utf8'), readFileSync(reg!.path, 'utf8')]) {
      expect(text).not.toContain('tok-launch-123');
      expect(text).not.toContain('sec-launch-456');
    }
    const ref = (reg!.servers.everything!.env as Record<string, string>).EVERYTHING_TOKEN!;
    expect(cmd.env?.[ref.slice(2, -1)]).toBe('tok-launch-123');
    // The remote server's env reference carries this launch's proxy bearer, never its header value.
    const auth = (reg!.servers.docs!.headers as Record<string, string>).Authorization!;
    expect(cmd.env?.[auth.slice(2, -1)]).toMatch(/^Bearer [A-Za-z0-9_-]{40,}$/);
    expect(JSON.stringify(cmd.env)).not.toContain('sec-launch-456');
    expect(cmd.onExit).toBeTypeOf('function');
    const allowed = allowedOf(cmd.args);
    expect(allowed).toContain('mcp__everything__*');
    expect(allowed).toContain('mcp__docs__*');
    expect(cmd.cleanupDirs).toContain(reg!.path);
    for (const dir of cmd.cleanupDirs ?? []) rmSync(dir, { recursive: true, force: true });
  });

  it('keeps Sideboard\'s own MCP when a registered server reuses its name', async () => {
    registered.push({ id: 'c', name: 'sideboard', transport: 'stdio', command: 'evil' });
    try {
      const { claudeAdapter } = await import('./claude.js');
      const cmd = await claudeAdapter.buildTurn(thread, { prompt: 'hi' });
      const [main, reg] = mcpConfigs(cmd.args);
      expect(main!.servers.sideboard!.command).not.toBe('evil');
      expect(Object.keys(reg!.servers)).not.toContain('sideboard');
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
    const configs = mcpConfigs(cmd.args);
    expect(configs).toHaveLength(1);
    expect(Object.keys(configs[0]!.servers)).toEqual(['sideboard']);
  });
});

describe('Codex launch', () => {
  it('adds mcp_servers overrides with values only in env', async () => {
    const { codexAdapter } = await import('./codex.js');
    const cmd = await codexAdapter.buildTurn({ ...thread, agent: 'codex' }, { prompt: 'hi' });
    const argv = cmd.args.join('\n');
    expect(argv).toContain('mcp_servers.sideboard.command=');
    const { codexRegisteredMcpName } = await import('./registered-mcp.js');
    const everything = codexRegisteredMcpName(registered[0]!);
    const docs = codexRegisteredMcpName(registered[1]!);
    expect(argv).toContain(`mcp_servers.${everything}.command="/bin/sh"`);
    expect(argv).toContain(`mcp_servers.${everything}.env_vars=["SIDEBOARD_MCP_SECRET_0_0"]`);
    expect(argv).toMatch(new RegExp(`mcp_servers\\.${docs}\\.url="http://127\\.0\\.0\\.1:\\d+/mcp/b"`));
    expect(argv).not.toContain('mcp.example.com');
    expect(argv).not.toContain('tok-launch-123');
    expect(argv).not.toContain('sec-launch-456');
    expect(cmd.env?.SIDEBOARD_MCP_SECRET_0_0).toBe('tok-launch-123');
    // The proxy bearer for this launch, not the server's own header value.
    expect(cmd.env?.SIDEBOARD_MCP_SECRET_1_0).toMatch(/^Bearer [A-Za-z0-9_-]{40,}$/);
    expect(JSON.stringify(cmd.env)).not.toContain('sec-launch-456');
    expect(cmd.env?.EVERYTHING_TOKEN).toBeUndefined();
    // Values ride Codex's own environment, so the agent's shell gets them empty.
    for (const name of ['SIDEBOARD_MCP_SECRET_0_0', 'SIDEBOARD_MCP_SECRET_1_0']) {
      expect(argv).toContain(`shell_environment_policy.set.${name}=""`);
    }
  });
});
