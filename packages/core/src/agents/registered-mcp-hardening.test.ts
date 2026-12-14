import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpHttpHandle } from '../mcp/http/http-server.js';
import { connectMcpServer, disconnectMcpServer, mcpServerAccessToken } from '../integrations/mcp-server-oauth.js';
import { testMcpServer } from '../integrations/mcp-server-test.js';
import { listMcpServers, mcpServersPath, saveMcpServer, setMcpServerEnabled } from '../store/mcp-servers.js';
import { readMcpServerOAuth } from '../store/mcp-servers-oauth.js';
import { closeRegisteredMcpProxy } from './registered-mcp-proxy.js';
import { browserApproves, isolatedStore, patchSignIn, startOAuthUpstream, startStaticKeyUpstream } from './registered-mcp-fixtures.js';
import { registeredMcpLaunchForThread } from './registered-mcp.js';

const realFetch = globalThis.fetch;

/** PR #579 review: credential handling under races, rotation, withdrawal, and hostile servers. */

let store: ReturnType<typeof isolatedStore>;
let upstream: McpHttpHandle | null = null;

beforeEach(() => {
  store = isolatedStore();
  vi.stubEnv('SIDEBOARD_APP_DATA', store.dataDir);
  vi.stubEnv('SIDEBOARD_SECRET_VAULT', 'plain');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await closeRegisteredMcpProxy();
  await upstream?.close();
  upstream = null;
  vi.unstubAllEnvs();
  store.cleanup();
});

const record = (id: string) => listMcpServers().find((s) => s.id === id)!;

async function signedIn(): Promise<{ h: McpHttpHandle; id: string }> {
  const h = (upstream = await startOAuthUpstream());
  const [s] = saveMcpServer({ name: 'docs', scope: { kind: 'all' }, transport: 'http', url: h.mcpUrl });
  await connectMcpServer(s!.id, { clientMetadataUrl: null, openUrl: (url) => browserApproves(h, url) });
  return { h, id: s!.id };
}

/** Make the stored access token expire within the refresh window. */
function nearExpiry(id: string): void {
  patchSignIn(id, (secrets) => ({ ...secrets, expiresAt: Date.now() + 30_000 }));
}

const tokenRequest = (input: unknown) => String(input instanceof Request ? input.url : input).endsWith('/token');

describe('#1 rotated refresh tokens', () => {
  it('Test refreshes once and keeps using the current credential across its requests', async () => {
    const { id } = await signedIn();
    nearExpiry(id);
    const [tested] = await testMcpServer(id);
    expect(tested!.status).toMatchObject({ state: 'connected', tools: 1 });
    expect(record(id).oauth?.state).toBe('connected');
  }, 30_000);
});

describe('#2 Disconnect during a refresh', () => {
  it('stays disconnected when the in-flight refresh finishes afterwards', async () => {
    const { id } = await signedIn();
    nearExpiry(id);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let sawToken!: () => void;
    const tokenStarted = new Promise<void>((resolve) => (sawToken = resolve));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      // The authorization server cannot be reached for revocation (or offers none).
      if (String(input instanceof Request ? input.url : input).endsWith('/revoke')) throw new TypeError('fetch failed');
      if (tokenRequest(input)) {
        sawToken();
        await gate;
      }
      return realFetch(input as Parameters<typeof fetch>[0], init);
    });
    const pending = mcpServerAccessToken(record(id));
    await tokenStarted;
    await disconnectMcpServer(id);
    release();
    await pending;
    expect(record(id).oauth).toBeUndefined();
    expect(readMcpServerOAuth({ id, oauth: undefined })).toBeNull();
  }, 30_000);
});

const urlOf = (input: unknown) => String(input instanceof Request ? input.url : input);

/** Raw HTTP to the proxy: headers and part of the body now, the rest when `finish` is called. */
function slowPost(url: string, bearer: string, body: string) {
  const u = new URL(url);
  let pending: ReturnType<typeof request> | null = null;
  const status = new Promise<number>((resolve, reject) => {
    const req = request(
      { host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.write(body.slice(0, 10));
    pending = req;
  });
  return { status, finish: () => pending!.end(body.slice(10)) };
}

describe('#3 access withdrawn mid-request', () => {
  it('a server turned off while the request body is still arriving is never forwarded', async () => {
    const up = await startStaticKeyUpstream('k');
    try {
      const [s] = saveMcpServer({ name: 'keyed', scope: { kind: 'all' }, transport: 'http', url: up.url, headers: [{ key: 'X-Api-Key', value: 'k' }] });
      const launch = await registeredMcpLaunchForThread({ sourceType: 'branch', repoPath: store.repoA, worktreePath: store.repoA });
      const entry = launch.servers[0]!;
      const bearer = entry.headers!.Authorization!.slice('Bearer '.length);
      const call = slowPost(entry.url!, bearer, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      setMcpServerEnabled(s!.id, false);
      call.finish();
      expect(await call.status).not.toBe(200);
      expect(up.seen).toHaveLength(0);
      launch.end();
    } finally {
      await up.close();
    }
  }, 30_000);

  it('a server turned off by another process (no change event here) is refused right before forwarding', async () => {
    const up = await startStaticKeyUpstream('k');
    try {
      saveMcpServer({ name: 'keyed', scope: { kind: 'all' }, transport: 'http', url: up.url, headers: [{ key: 'X-Api-Key', value: 'k' }] });
      const launch = await registeredMcpLaunchForThread({ sourceType: 'branch', repoPath: store.repoA, worktreePath: store.repoA });
      const entry = launch.servers[0]!;
      const bearer = entry.headers!.Authorization!.slice('Bearer '.length);
      const call = slowPost(entry.url!, bearer, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      // `sideboard serve` or the desktop writing the shared list: this process gets no event.
      const list = JSON.parse(readFileSync(mcpServersPath(), 'utf8')) as { servers: Array<{ enabled: boolean }> };
      list.servers[0]!.enabled = false;
      writeFileSync(mcpServersPath(), JSON.stringify(list));
      call.finish();
      expect(await call.status).toBe(403);
      expect(up.seen).toHaveLength(0);
      launch.end();
    } finally {
      await up.close();
    }
  }, 30_000);

  it('Disconnect closes a live stream that is already open', async () => {
    const { id } = await signedIn();
    const launch = await registeredMcpLaunchForThread({ sourceType: 'branch', repoPath: store.repoA, worktreePath: store.repoA });
    const entry = launch.servers[0]!;
    const headers = { authorization: entry.headers!.Authorization!, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    const init = await fetch(entry.url!, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'a', version: '0' } } }),
    });
    const session = init.headers.get('mcp-session-id')!;
    await init.text();
    const sessionHeaders = { ...headers, 'mcp-session-id': session, 'mcp-protocol-version': '2025-06-18' };
    await (await fetch(entry.url!, { method: 'POST', headers: sessionHeaders, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).text();
    const stream = await fetch(entry.url!, { method: 'GET', headers: { ...sessionHeaders, accept: 'text/event-stream' } });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    const ended = (async () => {
      try {
        for (;;) if ((await reader.read()).done) return 'closed';
      } catch {
        return 'closed';
      }
    })();
    await disconnectMcpServer(id);
    const outcome = await Promise.race([ended, new Promise((resolve) => setTimeout(() => resolve('still open'), 2000))]);
    expect(outcome).toBe('closed');
    launch.end();
  }, 30_000);
});

describe('#4 no credentials in settings, Test errors, or IPC', () => {
  it('a refresh error that echoes the refresh token stores only a category and fixed text', async () => {
    const { id } = await signedIn();
    nearExpiry(id);
    const refreshToken = readMcpServerOAuth(record(id))!.refreshToken!;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (tokenRequest(input)) {
        return new Response(JSON.stringify({ error: 'invalid_grant', error_description: `refresh token ${refreshToken} is revoked` }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      return realFetch(input as Parameters<typeof fetch>[0], init);
    });
    expect(await mcpServerAccessToken(record(id))).toBeNull();
    expect(record(id).oauth).toMatchObject({ state: 'needs-auth', errorKind: 'invalid_grant' });
    expect(readFileSync(mcpServersPath(), 'utf8')).not.toContain(refreshToken);
  }, 30_000);

  it('Test redacts an access token the server echoes back', async () => {
    const { h, id } = await signedIn();
    const accessToken = readMcpServerOAuth(record(id))!.accessToken;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (urlOf(input) === h.mcpUrl) return new Response(`upstream broke; you sent Bearer ${accessToken}`, { status: 500 });
      return realFetch(input as Parameters<typeof fetch>[0], init);
    });
    const [tested] = await testMcpServer(id);
    expect(tested!.status?.state).toBe('failed');
    expect(JSON.stringify(listMcpServers())).not.toContain(accessToken);
  }, 30_000);

  it('a Connect error that echoes the client secret reaches IPC redacted', async () => {
    const h = (upstream = await startOAuthUpstream());
    const [s] = saveMcpServer({ name: 'docs', scope: { kind: 'all' }, transport: 'http', url: h.mcpUrl });
    const secret = 'cs-secret-4f1c9a7e2b';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const res = await realFetch(input as Parameters<typeof fetch>[0], init);
      if (urlOf(input).endsWith('/register')) {
        const client = (await res.json()) as Record<string, unknown>;
        return Response.json({ ...client, client_secret: secret, token_endpoint_auth_method: 'client_secret_post' }, { status: 201 });
      }
      if (tokenRequest(input)) {
        return Response.json({ error: 'invalid_client', error_description: `client_secret ${secret} rejected` }, { status: 401 });
      }
      return res;
    });
    const err = await connectMcpServer(s!.id, { clientMetadataUrl: null, openUrl: (url) => browserApproves(h, url) }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(secret);
  }, 30_000);
});

describe('#5 HTTPS for every credential-bearing endpoint', () => {
  it('refuses a discovered http:// token endpoint before the browser opens', async () => {
    const h = (upstream = await startOAuthUpstream());
    const [s] = saveMcpServer({ name: 'docs', scope: { kind: 'all' }, transport: 'http', url: h.mcpUrl });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const res = await realFetch(input as Parameters<typeof fetch>[0], init);
      if (urlOf(input).includes('/.well-known/oauth-authorization-server')) {
        const meta = (await res.json()) as Record<string, unknown>;
        return Response.json({ ...meta, token_endpoint: 'http://as.example.test/token' });
      }
      return res;
    });
    const opened: string[] = [];
    await expect(
      connectMcpServer(s!.id, { clientMetadataUrl: null, openUrl: (url) => void opened.push(url) }),
    ).rejects.toThrow(/https/i);
    expect(opened).toEqual([]);
  }, 30_000);

  it('never sends a refresh token to a stored http:// token endpoint, or follows a token-endpoint redirect', async () => {
    const { id } = await signedIn();

    const seen: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      seen.push(urlOf(input));
      if (tokenRequest(input)) return new Response(null, { status: 307, headers: { location: 'http://as.example.test/token' } });
      return realFetch(input as Parameters<typeof fetch>[0], init);
    });
    // A redirect away from the token endpoint is not followed.
    nearExpiry(id);
    await mcpServerAccessToken(record(id), { force: true });
    expect(seen.some((u) => u.includes('as.example.test'))).toBe(false);
    // A stored http:// endpoint is never called.
    seen.length = 0;
    patchSignIn(id, (fresh) => ({
      ...fresh,
      expiresAt: Date.now() + 30_000,
      metadata: { ...fresh.metadata, token_endpoint: 'http://as.example.test/token' },
    }));
    await mcpServerAccessToken(record(id), { force: true });
    expect(seen.some((u) => u.includes('as.example.test'))).toBe(false);
  }, 30_000);
});
