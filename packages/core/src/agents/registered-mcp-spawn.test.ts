import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpHttpHandle } from '../mcp/http/http-server.js';
import { connectMcpServer } from '../integrations/mcp-server-oauth.js';
import { listMcpServers, saveMcpServer } from '../store/mcp-servers.js';
import { readMcpServerOAuth } from '../store/mcp-servers-oauth.js';
import type { Thread } from '../types/thread.js';
import { closeRegisteredMcpProxy } from './registered-mcp-proxy.js';
import { browserApproves, isolatedStore, startOAuthUpstream, startStaticKeyUpstream } from './registered-mcp-fixtures.js';
import type { TurnCommand } from './types.js';

/**
 * Spawn interception: build the real turn every harness spawns (argv, env,
 * stdin, and the config files it points at) after a real OAuth sign-in and
 * with a static-header server registered. No access token, refresh token, or
 * header value appears anywhere in it; only the proxy's loopback URL and the
 * per-launch bearer do, and that bearer stops working when the process exits.
 */

vi.mock('../store/app-settings.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../store/app-settings.js')>();
  return {
    ...orig,
    resolveClaudeExecutable: () => 'claude',
    claudeChromeEnabled: () => false,
    isLinearConnected: () => false,
    isAbleTimeConnected: () => false,
  };
});
vi.mock('../git/run.js', () => ({ run: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })) }));
vi.mock('../mcp-ui/host.js', () => ({ proxyClaudeUserMcp: async () => ({ connectorServers: [], entries: {} }) }));

let store: ReturnType<typeof isolatedStore>;
let upstream: McpHttpHandle | null = null;
let staticUp: Awaited<ReturnType<typeof startStaticKeyUpstream>> | null = null;

beforeEach(() => {
  store = isolatedStore();
  vi.stubEnv('SIDEBOARD_APP_DATA', store.dataDir);
  vi.stubEnv('SIDEBOARD_SECRET_VAULT', 'plain');
  vi.stubEnv('CODEX_HOME', store.dataDir);
  vi.stubEnv('HOME', store.dataDir);
});

afterEach(async () => {
  await closeRegisteredMcpProxy();
  await upstream?.close();
  await staticUp?.close();
  upstream = null;
  staticUp = null;
  vi.unstubAllEnvs();
  store.cleanup();
});

function thread(agent: Thread['agent']): Thread {
  return {
    id: `t-${agent}`,
    ref: `t-${agent}`,
    agent,
    title: 'x',
    sourceType: 'branch',
    sourceRef: 'main',
    repoPath: store.repoA,
    worktreePath: store.repoA,
    branchName: 'main',
    sessionId: null,
    autonomy: 'default',
    model: null,
    effort: 'high',
    fast: false,
    planMode: false,
    messages: [],
    attachments: [],
    status: 'idle',
    createdAt: '',
    updatedAt: '',
  } as unknown as Thread;
}

/** Everything the child receives: argv, env, stdin, and every file argv or the env names. */
function launchText(cmd: TurnCommand): string {
  const parts = [cmd.file, ...cmd.args, JSON.stringify(cmd.env ?? {}), cmd.stdin ?? ''];
  const paths = [...cmd.args, ...(cmd.cleanupDirs ?? [])].filter((p) => p.startsWith('/') && existsSync(p) && statSync(p).isFile());
  for (const p of paths) parts.push(readFileSync(p, 'utf8'));
  return parts.join('\n');
}

async function signedInSetup() {
  const h = (upstream = await startOAuthUpstream());
  staticUp = await startStaticKeyUpstream('sec-static-9');
  saveMcpServer({ name: 'docs', scope: { kind: 'all' }, transport: 'http', url: h.mcpUrl });
  saveMcpServer({
    name: 'keyed',
    scope: { kind: 'project', repo: store.repoA },
    transport: 'http',
    url: staticUp.url,
    headers: [{ key: 'X-Api-Key', value: 'sec-static-9' }],
  });
  const docs = listMcpServers().find((s) => s.name === 'docs')!;
  await connectMcpServer(docs.id, { clientMetadataUrl: null, openUrl: (url) => browserApproves(h, url) });
  const secrets = readMcpServerOAuth(listMcpServers().find((s) => s.name === 'docs')!)!;
  expect(secrets.refreshToken).toBeTruthy();
  return { h, secrets, forbidden: [secrets.accessToken, secrets.refreshToken!, 'sec-static-9'] };
}

const LOOPBACK = /http:\/\/127\.0\.0\.1:\d+\/mcp\/[a-f0-9]+/g;

async function adapterFor(agent: 'claude' | 'codex' | 'cursor' | 'opencode') {
  if (agent === 'claude') return (await import('./claude.js')).claudeAdapter;
  if (agent === 'codex') return (await import('./codex.js')).codexAdapter;
  if (agent === 'cursor') return (await import('./cursor.js')).cursorAdapter;
  return (await import('./opencode.js')).opencodeAdapter;
}

describe('spawn interception: agents get the proxy, never a credential', () => {
  for (const agent of ['claude', 'codex', 'cursor', 'opencode'] as const) {
    it(`${agent}: no token or header value in argv, env, stdin, or configs; only the loopback URL and a bearer that dies with the process`, async () => {
      const { forbidden } = await signedInSetup();
      const adapter = await adapterFor(agent);
      const cmd = await adapter.buildTurn(thread(agent), { prompt: 'hi' });
      try {
        const text = launchText(cmd);
        for (const secret of forbidden) expect(text).not.toContain(secret);
        const urls = new Set(text.match(LOOPBACK) ?? []);
        expect(urls.size).toBe(2); // docs (All projects) and keyed (this project)
        const bearer = /Bearer ([A-Za-z0-9_-]{40,})/.exec(text)?.[1];
        expect(bearer).toBeTruthy();

        // The bearer works for this launch…
        const [url] = [...urls];
        const call = () =>
          fetch(url!, {
            method: 'POST',
            headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'a', version: '0' } } }),
          }).then(async (r) => (await r.body?.cancel(), r.status));
        expect(await call()).toBe(200);
        // …and is refused once the agent process exits.
        cmd.onExit?.();
        expect(await call()).toBe(401);
      } finally {
        for (const dir of cmd.cleanupDirs ?? []) rmSync(dir, { recursive: true, force: true });
        rmSync(`${store.repoA}/.context`, { recursive: true, force: true });
      }
    }, 30_000);
  }
});
