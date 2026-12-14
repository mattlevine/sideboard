import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { McpHttpHandle } from '../mcp/http/http-server.js';
import { connectMcpServer, mcpServerAccessToken } from '../integrations/mcp-server-oauth.js';
import { testMcpServer } from '../integrations/mcp-server-test.js';
import {
  listMcpServers,
  mcpServerSecretsPath,
  mcpServersPath,
  onMcpServersChanged,
  saveMcpServer,
  setMcpServerEnabled,
  type McpServerRecord,
} from '../store/mcp-servers.js';
import { readMcpServerOAuth, writeMcpServerOAuth } from '../store/mcp-servers-oauth.js';
import { closeRegisteredMcpProxy } from './registered-mcp-proxy.js';
import { registeredMcpLaunchForThread } from './registered-mcp.js';
import {
  browserApproves,
  isolatedStore,
  startOAuthUpstream,
  startStaticKeyUpstream,
} from './registered-mcp-fixtures.js';

/**
 * Settings → Connectors → MCP servers, slice 2: Sideboard signs in to a remote
 * server (here #566's on-Mac authorization server, never a real account), keeps
 * the tokens, and agents reach the server only through the loopback proxy with
 * a per-launch bearer bound to their project.
 */

let store: ReturnType<typeof isolatedStore>;
let upstream: McpHttpHandle | null = null;
const closers: Array<() => Promise<void>> = [];

beforeEach(() => {
  store = isolatedStore();
  vi.stubEnv('SIDEBOARD_APP_DATA', store.dataDir);
  vi.stubEnv('SIDEBOARD_SECRET_VAULT', 'plain');
});

afterEach(async () => {
  await closeRegisteredMcpProxy();
  await upstream?.close();
  upstream = null;
  for (const close of closers.splice(0)) await close();
  vi.unstubAllEnvs();
  store.cleanup();
});

const threadIn = (repo: string) => ({ sourceType: 'branch' as const, repoPath: repo, worktreePath: repo });

function addRemote(name: string, url: string, scope: McpServerRecord['scope'], headers?: Array<{ key: string; value: string }>): string {
  const list = saveMcpServer({ name, scope, transport: 'http', url, ...(headers ? { headers } : {}) });
  return list.find((s) => s.name === name)!.id;
}

const record = (id: string) => listMcpServers().find((s) => s.id === id)!;

/** Sign in through the real flow; returns the authorize URL the browser opened. */
async function signIn(id: string, h: McpHttpHandle, opts: Partial<Parameters<typeof connectMcpServer>[1]> = {}): Promise<URL> {
  let opened = '';
  await connectMcpServer(id, {
    clientMetadataUrl: null,
    ...opts,
    openUrl: async (url) => {
      opened = url;
      await browserApproves(h, url);
    },
  });
  return new URL(opened);
}

/** What an agent does with its launch entry: a Streamable HTTP client with the given headers. */
async function agentClient(server: { url?: string; headers?: Record<string, string> }): Promise<Client> {
  const client = new Client({ name: 'agent', version: '0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(server.url!), { requestInit: { headers: server.headers ?? {} } }),
  );
  closers.push(() => client.close());
  return client;
}

async function whoami(client: Client): Promise<string> {
  const res = (await client.callTool({ name: 'whoami', arguments: {} })) as { content: Array<{ text: string }> };
  return res.content[0]!.text;
}

async function post(url: string, bearer: string): Promise<number> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  await res.body?.cancel();
  return res.status;
}

describe('Connect: Sideboard as the OAuth client', () => {
  it('discovers from the 401, registers (DCR), signs in with PKCE S256 and resource, and keeps tokens in the vault only', async () => {
    const h = (upstream = await startOAuthUpstream());
    const id = addRemote('docs', h.mcpUrl, { kind: 'all' });
    const authUrl = await signIn(id, h);
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('resource')).toBe(h.mcpUrl);
    expect(authUrl.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

    const r = record(id);
    expect(r.oauth).toMatchObject({ state: 'connected' });
    const secrets = readMcpServerOAuth(r)!;
    expect(secrets.refreshToken).toBeTruthy();
    expect(secrets.resource).toBe(h.mcpUrl);
    // The list (what IPC, logs, and list_mcp_servers read) never holds a token.
    const listText = readFileSync(mcpServersPath(), 'utf8');
    expect(listText).not.toContain(secrets.accessToken);
    expect(listText).not.toContain(secrets.refreshToken!);
    expect(readFileSync(mcpServerSecretsPath(), 'utf8')).toContain(`${id}#oauth@${r.oauth!.version}`);

    // Test uses the sign-in.
    const [tested] = await testMcpServer(id);
    expect(tested!.status).toMatchObject({ state: 'connected', tools: 1 });
  }, 30_000);

  it('uses Sideboard\'s Client ID Metadata Document when the server supports CIMD', async () => {
    const cimd = 'https://www.sideboard.build/oauth/mcp-client.json';
    const port = await freePort();
    const doc = {
      client_id: cimd,
      client_name: 'Sideboard',
      redirect_uris: [`http://127.0.0.1:${port}/callback`],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
    const h = (upstream = await startOAuthUpstream({
      cimdHosts: ['www.sideboard.build'],
      fetchImpl: (async () => new Response(JSON.stringify(doc), { headers: { 'content-type': 'application/json' } })) as typeof fetch,
    }));
    const id = addRemote('docs', h.mcpUrl, { kind: 'all' });
    const authUrl = await signIn(id, h, { clientMetadataUrl: cimd, callbackPort: port });
    expect(authUrl.searchParams.get('client_id')).toBe(cimd);
    expect(readMcpServerOAuth(record(id))!.client.client_id).toBe(cimd);
  }, 30_000);
});

describe('the loopback proxy', () => {
  it('forwards an agent call with the real token; the agent holds only the loopback URL and its bearer', async () => {
    const h = (upstream = await startOAuthUpstream());
    const id = addRemote('docs', h.mcpUrl, { kind: 'all' });
    await signIn(id, h);
    const launch = await registeredMcpLaunchForThread(threadIn(store.repoA));
    const [entry] = launch.servers;
    expect(entry!.url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:\\d+/mcp/${id}$`));
    expect(Object.keys(entry!.headers!)).toEqual(['Authorization']);
    const secrets = readMcpServerOAuth(record(id))!;
    expect(JSON.stringify(launch.servers)).not.toContain(secrets.accessToken);
    const client = await agentClient(entry!);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['whoami']);
    expect(await whoami(client)).toBe('upstream:oauth');
    launch.end();
  }, 30_000);

  it('adds static header values the agent never sees', async () => {
    const up = await startStaticKeyUpstream('sec-static-1');
    closers.push(up.close);
    const id = addRemote('keyed', up.url, { kind: 'all' }, [{ key: 'X-Api-Key', value: 'sec-static-1' }]);
    const launch = await registeredMcpLaunchForThread(threadIn(store.repoA));
    expect(JSON.stringify(launch.servers)).not.toContain('sec-static-1');
    expect(await whoami(await agentClient(launch.servers.find((s) => s.id === id)!))).toBe('upstream:static');
    expect(up.seen).toContain('sec-static-1');
    launch.end();
  }, 30_000);

  it('refuses a project-A bearer for a project-B server, a bearer from an ended launch, and a server turned off', async () => {
    const up = await startStaticKeyUpstream('k');
    closers.push(up.close);
    const shared = addRemote('shared', up.url, { kind: 'all' }, [{ key: 'X-Api-Key', value: 'k' }]);
    const onlyB = addRemote('only-b', up.url, { kind: 'project', repo: store.repoB }, [{ key: 'X-Api-Key', value: 'k' }]);
    const a = await registeredMcpLaunchForThread(threadIn(store.repoA));
    const b = await registeredMcpLaunchForThread(threadIn(store.repoB));
    expect(a.servers.map((s) => s.name)).toEqual(['shared']);
    expect(b.servers.map((s) => s.name).sort()).toEqual(['only-b', 'shared']);
    const bearerA = a.servers[0]!.headers!.Authorization!.slice('Bearer '.length);
    const bearerB = b.servers[0]!.headers!.Authorization!.slice('Bearer '.length);
    const base = a.servers[0]!.url!.replace(/\/mcp\/.*$/, '');

    expect(await post(`${base}/mcp/${shared}`, bearerA)).toBe(200);
    expect(await post(`${base}/mcp/${onlyB}`, bearerA)).toBe(403);
    expect(await post(`${base}/mcp/${onlyB}`, bearerB)).toBe(200);
    expect(await post(`${base}/mcp/${onlyB}`, 'not-a-launch')).toBe(401);

    // Re-scoped to project A while B's launch runs: B is refused on the next call.
    saveMcpServer({ id: onlyB, name: 'only-b', scope: { kind: 'project', repo: store.repoA }, transport: 'http', url: up.url, headers: [{ key: 'X-Api-Key' }] });
    expect(await post(`${base}/mcp/${onlyB}`, bearerB)).toBe(403);

    // Turned off: refused at once for every launch.
    setMcpServerEnabled(shared, false);
    expect(await post(`${base}/mcp/${shared}`, bearerA)).toBe(403);
    setMcpServerEnabled(shared, true);
    expect(await post(`${base}/mcp/${shared}`, bearerA)).toBe(200);

    // The agent process exited.
    a.end();
    expect(await post(`${base}/mcp/${shared}`, bearerA)).toBe(401);
    expect(await post(`${base}/mcp/${shared}`, bearerB)).toBe(200);
    b.end();
  }, 30_000);
});

describe('token lifetime', () => {
  it('refreshes a token about to expire before forwarding', async () => {
    const h = (upstream = await startOAuthUpstream());
    const id = addRemote('docs', h.mcpUrl, { kind: 'all' });
    await signIn(id, h);
    const before = readMcpServerOAuth(record(id))!;
    // Force a short expiry: 30s left is inside the refresh window.
    writeMcpServerOAuth(id, { ...before, expiresAt: Date.now() + 30_000 }, h.mcpUrl);
    const launch = await registeredMcpLaunchForThread(threadIn(store.repoA));
    expect(await whoami(await agentClient(launch.servers[0]!))).toBe('upstream:oauth');
    const after = readMcpServerOAuth(record(id))!;
    expect(after.accessToken).not.toBe(before.accessToken);
    expect(after.expiresAt! - Date.now()).toBeGreaterThan(10 * 60_000);
    expect(record(id).oauth?.state).toBe('connected');
    launch.end();
  }, 30_000);

  it('a revoked grant: the refresh fails, the server shows Needs sign-in, and Needs you hears about it', async () => {
    const h = (upstream = await startOAuthUpstream());
    const id = addRemote('docs', h.mcpUrl, { kind: 'all' });
    await signIn(id, h);
    const changes: McpServerRecord[][] = [];
    const off = onMcpServersChanged((servers) => changes.push(servers));
    const launch = await registeredMcpLaunchForThread(threadIn(store.repoA));
    const client = await agentClient(launch.servers[0]!);
    expect(await whoami(client)).toBe('upstream:oauth');

    for (const g of h.auth.listGrants()) h.auth.revokeGrant(g.id);
    await expect(whoami(client)).rejects.toThrow();
    const r = record(id);
    expect(r.oauth?.state).toBe('needs-auth');
    expect(r.status?.state).toBe('needs-auth');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(changes.some((list) => list.some((s) => s.id === id && s.oauth?.state === 'needs-auth'))).toBe(true);
    // No longer used: the proxy and Test refuse without calling out.
    expect(await mcpServerAccessToken(r)).toBeNull();
    const [tested] = await testMcpServer(id);
    expect(tested!.status?.state).toBe('needs-auth');

    // Reconnect brings it back.
    await signIn(id, h);
    expect(record(id).oauth?.state).toBe('connected');
    const again = await registeredMcpLaunchForThread(threadIn(store.repoA));
    expect(await whoami(await agentClient(again.servers[0]!))).toBe('upstream:oauth');
    off();
    launch.end();
    again.end();
  }, 30_000);
});

describe('Test with a sign-in', () => {
  it('a revoked grant: Test tries one refresh, then shows Needs sign-in on the server and in Needs you', async () => {
    const h = (upstream = await startOAuthUpstream());
    const id = addRemote('docs', h.mcpUrl, { kind: 'all' });
    await signIn(id, h);
    for (const g of h.auth.listGrants()) h.auth.revokeGrant(g.id);
    const [tested] = await testMcpServer(id);
    expect(tested!.status?.state).toBe('needs-auth');
    expect(record(id).oauth).toMatchObject({ state: 'needs-auth', error: expect.stringMatching(/Refresh failed/) });
  }, 30_000);
});

async function freePort(): Promise<number> {
  const { createServer } = await import('node:net');
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}
