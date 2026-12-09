import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeAdapter } from './claude.js';
import { setClaudePosthogConnectorForTests } from './claude-posthog-connector.js';

const posthog = { connected: false };

vi.mock('../store/app-settings.js', () => ({
  resolveClaudeExecutable: () => 'claude',
  claudeChromeEnabled: () => false,
  isLinearConnected: () => false,
  isAbleTimeConnected: () => false,
  isPosthogConnected: () => posthog.connected,
  loadAppSettings: () => ({ environment: {}, claude: {} }),
}));

vi.mock('../git/run.js', () => ({
  run: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })),
}));

vi.mock('./orch-mcp-isolation.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./orch-mcp-isolation.js')>();
  return { ...orig, listUserClaudeMcpServerEntries: () => ({}) };
});

const proxied: { entries: Record<string, Record<string, unknown>>; connectorServers: string[] } = {
  entries: {},
  connectorServers: [],
};
const listed: { connectors: Array<{ id: string; displayName: string }> } = { connectors: [] };

vi.mock('../mcp-ui/host.js', () => ({
  proxyClaudeUserMcp: async () => ({
    entries: { ...proxied.entries },
    connectorServers: [...proxied.connectorServers],
  }),
}));

vi.mock('../mcp-ui/claude-connectors.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../mcp-ui/claude-connectors.js')>();
  return { ...orig, listClaudeAiConnectors: async () => listed.connectors };
});

const connector = {
  type: 'claudeai-proxy' as const,
  id: 'mcpsrv_posthog',
  url: 'https://mcp-proxy.anthropic.com/v1/mcp/mcpsrv_posthog',
  displayName: 'PostHog',
  alwaysLoad: true,
};

const thread = {
  id: 't1',
  agent: 'claude' as const,
  worktreePath: '/tmp/wt',
  repoPath: '/tmp/repo',
  sessionId: null,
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

function mcpServers(args: string[]): Record<string, { type?: string; id?: string }> {
  const idx = args.indexOf('--mcp-config');
  return JSON.parse(readFileSync(args[idx + 1]!, 'utf8')).mcpServers;
}

describe('claude PostHog connector turn', () => {
  let dataDir = '';

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-claude-posthog-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    posthog.connected = false;
    proxied.entries = {};
    proxied.connectorServers = [];
    listed.connectors = [];
    setClaudePosthogConnectorForTests(async () => connector);
  });

  afterEach(() => {
    setClaudePosthogConnectorForTests(undefined);
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('passes the connector when Sideboard PostHog is not signed in', async () => {
    const cmd = await claudeAdapter.buildTurn(thread, { prompt: 'query events' });
    expect(mcpServers(cmd.args)['claude.ai PostHog']).toMatchObject({
      type: 'claudeai-proxy',
      id: 'mcpsrv_posthog',
    });
    expect(cmd.args).toContain('--strict-mcp-config');
    expect(cmd.env?.ENABLE_CLAUDEAI_MCP_SERVERS).toBeUndefined();
    expect(cmd.args[cmd.args.indexOf('--append-system-prompt') + 1]).toMatch(
      /mcp__claude_ai_PostHog__\*/,
    );
    vi.stubEnv('SIDEBOARD_APP_DATA', '/tmp/sporting-jax/.sideboard/dev-app-data');
    const local = await claudeAdapter.buildTurn(thread, { prompt: 'query events' });
    expect(local.env?.ENABLE_CLAUDEAI_MCP_SERVERS).toBeUndefined();
  });

  it('does not load PostHog twice when the connector list already proxied it', async () => {
    listed.connectors = [{ id: 'mcpsrv_posthog', displayName: 'PostHog EU' }];
    proxied.entries = { claude_ai_PostHog_EU: { type: 'http', url: 'http://127.0.0.1:1/x' } };
    proxied.connectorServers = ['claude_ai_PostHog_EU'];
    const cmd = await claudeAdapter.buildTurn(thread, { prompt: 'query events' });
    const servers = mcpServers(cmd.args);
    expect(servers['claude.ai PostHog']).toBeUndefined();
    expect(servers.claude_ai_PostHog_EU).toBeDefined();
    expect(cmd.args[cmd.args.indexOf('--append-system-prompt') + 1]).toMatch(
      /mcp__claude_ai_PostHog_EU__\*/,
    );
    expect(cmd.args).toContain('mcp__claude_ai_PostHog_EU__*');
  });

  it('does not auto-approve other claude.ai connectors from the account list', async () => {
    proxied.entries = {
      claude_ai_Gmail: { type: 'http', url: 'http://127.0.0.1:1/s/claude_ai_Gmail' },
      gmail_local: { type: 'http', url: 'http://127.0.0.1:1/s/gmail_local' },
    };
    proxied.connectorServers = ['claude_ai_Gmail'];
    const cmd = await claudeAdapter.buildTurn(thread, { prompt: 'send mail' });
    expect(mcpServers(cmd.args).claude_ai_Gmail).toBeDefined();
    expect(cmd.args).not.toContain('mcp__claude_ai_Gmail__*');
    expect(cmd.args).toContain('mcp__gmail_local__*');
    const approved = await claudeAdapter.buildTurn(
      { ...thread, approvedMcpServers: ['claude_ai_Gmail'] },
      { prompt: 'send mail' },
    );
    expect(approved.args).toContain('mcp__claude_ai_Gmail__*');
  });

  it('skips the connector when Sideboard PostHog is connected', async () => {
    posthog.connected = true;
    const cmd = await claudeAdapter.buildTurn(thread, { prompt: 'query events' });
    expect(cmd.args).toContain('mcp__sideboard__posthog_api');
    expect(mcpServers(cmd.args)['claude.ai PostHog']).toBeUndefined();
  });

  it('does not load the connector on orchestrator turns', async () => {
    const cmd = await claudeAdapter.buildTurn(
      { ...thread, sourceType: 'orchestration', repoPath: '__global__', worktreePath: '/tmp/global' },
      { prompt: 'list threads' },
    );
    expect(cmd.env?.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false');
    expect(mcpServers(cmd.args)['claude.ai PostHog']).toBeUndefined();
  });
});
