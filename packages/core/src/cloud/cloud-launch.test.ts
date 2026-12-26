import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { permissionMode } from '../agents/types.js';
import { workspaceOp } from './client/client-flows.js';
import { CONNECTOR_PLACEHOLDER, connectorLaunchEnv, isConnectorRoute } from './sprites/connectors.js';
import { installSpritesConnectors } from './sprites/serve-sprites.js';
import { FAKE_SETUP_TOKEN } from '../mirror/testing/fake-model-server.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { startWorkspaces } from './testing/workspace-stack.js';
import type { AgentSpawner } from './workspace/workspace-host.js';

/**
 * What a cloud workspace actually starts for Claude and Codex
 * (docs/system/self-hosted-cloud.md §22.7, SL0 and SL1): a real cloud host,
 * router and workspace host; only the spawn is intercepted.
 */

type Spawned = { argv: string[]; env: Record<string, string> };

function capture(into: Spawned[]): AgentSpawner {
  return {
    spawn: (spec) => {
      into.push({ argv: spec.argv, env: spec.env });
      return { stdout: Readable.from([]), stderr: Readable.from([]), exit: Promise.resolve(0), kill: () => {} };
    },
    killAll: async () => {},
  };
}

const env = (project: string, name: string, value: string) => ({ id: `env:${project}:${name}`, project, name, kind: 'env' as const, version: 1, value, cloudOnly: true, cloudOnlyConfirmed: true });
/** The value after each occurrence of a flag. */
const after = (argv: string[], flag: string) => argv.flatMap((a, i) => (a === flag ? [argv[i + 1]!] : []));

describe('cloud harness launches', { timeout: 30_000 }, () => {
  let stack: CloudStack;
  let ws: Awaited<ReturnType<typeof startWorkspaces>>;
  afterEach(async () => {
    await ws?.close();
    await stack?.close();
  });

  async function launch(opts: { agent: 'claude' | 'codex'; autonomy?: 'default' | 'full'; items?: ReturnType<typeof env>[]; connectors?: Parameters<typeof installSpritesConnectors>[1] }): Promise<Spawned> {
    stack = await startCloudStack();
    const { mac, result } = await approveAsOwner(stack, opts.items ?? [env('/a', 'A_OTHER', canary())]);
    expect(result.ok).toBe(true);
    ws = await startWorkspaces(stack);
    if (opts.connectors) installSpritesConnectors(stack.host, opts.connectors);
    const spawned: Spawned[] = [];
    const m = await ws.machine({ project: '/a', agent: opts.agent, ...(opts.autonomy ? { autonomy: opts.autonomy } : {}), spawner: capture(spawned) });
    m.start();
    await until(() => m.host.connected, 5000, 'connected');
    await workspaceOp(mac, m.workspaceId, 'send', { chatId: 'c', text: 'do it' });
    await until(() => spawned.length > 0, 10_000, 'harness started');
    return spawned[0]!;
  }

  it('a Claude launch sets CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1, over a project value', async () => {
    const run = await launch({ agent: 'claude', items: [env('/a', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST', '0'), env('/a', 'ANTHROPIC_API_KEY', 'sk-made-up')] });
    expect(run.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe('1');
    // Claude runs on the subscription sign-in (§22.8 D1, D4): a project’s API key is not used.
    expect(run.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(FAKE_SETUP_TOKEN);
    expect(run.env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('a launch with a subscription token carries no API key or base URL, and no Connector’s; a project’s own token is not used', async () => {
    const run = await launch({
      agent: 'claude',
      items: [env('/a', 'CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat01-made-up'), env('/a', 'ANTHROPIC_AUTH_TOKEN', 'made-up'), env('/a', 'OPENAI_API_KEY', 'sk-made-up'), env('/a', 'CODEX_API_KEY', 'sk-made-up'), env('/a', 'CLAUDE_CODE_USE_BEDROCK', '1')],
      connectors: { '/a': [{ kind: 'anthropic', id: 'connA1', key: 'ANTHROPIC_API_KEY' }] },
    });
    expect(run.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(FAKE_SETUP_TOKEN);
    expect(Object.keys(run.env).filter((k) => /^(ANTHROPIC_|OPENAI_|CLAUDE_CODE_USE_|CODEX_API_KEY)/.test(k))).toEqual([]);
  });

  it.each(['full', 'default'] as const)('Claude gets the permission mode the Mac would use for a %s-autonomy chat', async (autonomy) => {
    const run = await launch({ agent: 'claude', autonomy });
    const mac = permissionMode({ autonomy, planMode: false, sourceType: 'branch' });
    expect(after(run.argv, '--permission-mode')).toEqual([mac.claude]);
    expect(run.argv.includes('--dangerously-skip-permissions')).toBe(autonomy === 'full');
    // As on the Mac, the base tools and the launch's MCP servers are pre-approved.
    expect(after(run.argv, '--allowedTools')).toEqual(expect.arrayContaining(['Edit', 'Bash', 'mcp__linear__*']));
  });

  it.each(['full', 'default'] as const)('Codex gets the sandbox the Mac would use for a %s-autonomy chat, and asks nothing', async (autonomy) => {
    const run = await launch({ agent: 'codex', autonomy });
    expect(after(run.argv, '--sandbox')).toEqual([permissionMode({ autonomy, planMode: false, sourceType: 'branch' }).codexSandbox]);
    expect(after(run.argv, '-c')).toEqual(expect.arrayContaining(['approval_policy="never"', 'sandbox_workspace_write.network_access=true']));
    expect(run.argv.at(-1)).toBe('do it');
  });

  it('a workspace whose boot names no mode gets Default permissions, never more than was asked', async () => {
    const run = await launch({ agent: 'claude' });
    expect(after(run.argv, '--permission-mode')).toEqual(['acceptEdits']);
    expect(run.argv).not.toContain('--dangerously-skip-permissions');
  });

  it('a Codex launch runs on the ChatGPT sign-in: no API key, pushed or a Connector’s, and no gateway', async () => {
    const raw = canary();
    const run = await launch({ agent: 'codex', items: [env('/a', 'CODEX_API_KEY', raw), env('/a', 'OPENAI_API_KEY', 'sk-made-up')], connectors: { '/a': [{ kind: 'openai', id: 'connO1', key: 'OPENAI_API_KEY' }] } });
    expect(Object.keys(run.env).filter((k) => /^(OPENAI_|CODEX_API_KEY|SIDEBOARD_CODEX_AUTH)/.test(k))).toEqual([]);
    expect(after(run.argv, '-c').some((c) => c.startsWith('openai_base_url'))).toBe(false);
    // The account’s connected apps and installed plugins stay off in a cloud turn.
    expect(after(run.argv, '-c')).toEqual(expect.arrayContaining(['features.apps=false', 'features.plugins=false']));
    expect(JSON.stringify(run)).not.toContain(raw);
    expect(JSON.stringify(run)).not.toContain('fake-refresh-not-real');
  });

  it('no project value reaches the Codex command line: not a base URL, not a git config name', async () => {
    const secret = canary();
    const run = await launch({
      agent: 'codex',
      items: [env('/a', 'OPENAI_BASE_URL', `https://user:${secret}@proxy.example.com/v1`), env('/a', 'OPENAI_API_KEY', 'sk-made-up'), env('/a', 'GIT_CONFIG_KEY_0', `url.https://${secret}@github.com/.insteadOf`)],
    });
    expect(run.argv.join(' ')).not.toContain(secret);
    expect(after(run.argv, '-c').some((c) => c.startsWith('openai_base_url'))).toBe(false);
    // A key meant for that other address is not handed to Codex, which would send it to OpenAI.
    expect(run.env.CODEX_API_KEY).toBeUndefined();
  });
});

describe('a Connector route, the one base URL that goes on a command line', () => {
  it('is what a Connector puts in the launch env', () => {
    expect(isConnectorRoute('openai', connectorLaunchEnv([{ kind: 'openai', id: 'connO1' }]).env.OPENAI_BASE_URL!)).toBe(true);
  });

  it.each([
    'https://api.openai.com/v1',
    'http://127.10.0.2/v1/gateway/custom_api/connO1/v1?x=1',
    'http://127.10.0.2/v1/gateway/custom_api/a/../../secrets/v1',
    'http://127.10.0.2.example.com/v1/gateway/custom_api/connO1/v1',
  ])('is not %s', (url) => {
    expect(isConnectorRoute('openai', url)).toBe(false);
  });
});
