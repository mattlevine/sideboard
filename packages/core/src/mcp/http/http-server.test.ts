import { request } from 'node:http';
import { connect as tcpConnect } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { duplexPair } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { EXTERNAL_MCP_TOOLS } from '../profile.js';
import { redirectAllowed, DEFAULT_REDIRECT_ALLOW, type ConnectorState } from './connector-auth.js';
import { CONNECTOR_LIMITS } from './connector-limits.js';
import { OAUTH_RATE } from './rate-limit.js';
import { startMcpHttpServer, writeToolCalls, type McpHttpHandle, type McpHttpOptions } from './http-server.js';

/**
 * The official MCP SDK client (what hosted assistants implement) finds
 * the auth server from a 401, registers, runs PKCE, waits for the person's
 * approval, and then sees only the external profile.
 */

const REDIRECT = 'http://127.0.0.1:9/callback';

class MemoryProvider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier = '';
  authUrl?: URL;
  constructor(private readonly scope?: string) {}
  get redirectUrl() {
    return REDIRECT;
  }
  get clientMetadata() {
    return {
      client_name: 'Test assistant',
      redirect_uris: [REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...(this.scope ? { scope: this.scope } : {}),
    };
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.info = info;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(tokens: OAuthTokens) {
    this.saved = tokens;
  }
  redirectToAuthorization(url: URL) {
    this.authUrl = url;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier;
  }
}

let handle: McpHttpHandle | null = null;
afterEach(async () => {
  await handle?.close();
  handle = null;
  vi.unstubAllEnvs();
});

async function start(extra: Partial<McpHttpOptions> = {}): Promise<McpHttpHandle> {
  vi.resetModules();
  const { createSideboardMcpServer } = await import('../server.js');
  handle = await startMcpHttpServer({ createMcpServer: () => createSideboardMcpServer({ profile: 'external' }), ...extra });
  return handle;
}

/** The person's browser: open /authorize, the Mac approves, follow the wait page to the redirect. */
async function browserApproves(h: McpHttpHandle, authUrl: URL, approve = true): Promise<URL> {
  const page = await fetch(authUrl, { redirect: 'manual' });
  expect(page.status).toBe(200);
  const cookie = (page.headers.get('set-cookie') ?? '').split(';')[0]!;
  const [pending] = h.auth.listPending();
  expect(await page.text()).toContain(pending!.code);
  if (approve) h.auth.approve(pending!.code);
  else h.auth.deny(pending!.code);
  const wait = await fetch(`${h.origin}/authorize/wait?code=${pending!.code}`, { headers: { cookie }, redirect: 'manual' });
  expect(wait.status).toBe(302);
  return new URL(wait.headers.get('location')!);
}

async function signIn(h: McpHttpHandle, provider = new MemoryProvider()): Promise<Client> {
  const first = new StreamableHTTPClientTransport(new URL(h.mcpUrl), { authProvider: provider });
  await expect(new Client({ name: 't', version: '0' }).connect(first)).rejects.toBeInstanceOf(UnauthorizedError);
  expect(provider.authUrl?.searchParams.get('code_challenge_method')).toBe('S256');
  expect(provider.authUrl?.searchParams.get('resource')).toBe(h.mcpUrl);
  const back = await browserApproves(h, provider.authUrl!);
  expect(back.searchParams.get('iss')).toBe(h.origin);
  await first.finishAuth(back.searchParams.get('code')!);
  const client = new Client({ name: 't', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(h.mcpUrl), { authProvider: provider }));
  return client;
}

/** Raw HTTP for the headers fetch may not set (Host). */
function rawPost(url: string, headers: Record<string, string>, body: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('Sideboard MCP over HTTP', () => {
  it('publishes resource and auth server metadata and answers 401 with a pointer to it', async () => {
    const h = await start();
    const res = await fetch(h.mcpUrl, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain(`resource_metadata="${h.origin}/.well-known/oauth-protected-resource/mcp"`);
    const prm = (await (await fetch(`${h.origin}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, unknown>;
    expect(prm).toMatchObject({ resource: h.mcpUrl, authorization_servers: [h.origin] });
    const as = (await (await fetch(`${h.origin}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(as).toMatchObject({
      issuer: h.origin,
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
    });
  });

  it('lets the SDK client sign in after the person approves, and serves the external profile only', async () => {
    const h = await start();
    const client = await signIn(h);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([...EXTERNAL_MCP_TOOLS].sort());
    expect(names).not.toContain('computer_use');
    expect(names).not.toContain('set_env');
    const projects = await client.callTool({ name: 'list_projects', arguments: {} });
    expect(projects.isError).toBeFalsy();
    expect(h.sessionCount()).toBe(1);
    await client.close();
  }, 60_000);

  it('issues nothing when the person denies', async () => {
    const h = await start();
    const provider = new MemoryProvider();
    const first = new StreamableHTTPClientTransport(new URL(h.mcpUrl), { authProvider: provider });
    await expect(new Client({ name: 't', version: '0' }).connect(first)).rejects.toBeInstanceOf(UnauthorizedError);
    const back = await browserApproves(h, provider.authUrl!, false);
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('code')).toBeNull();
    expect(h.auth.listGrants()).toHaveLength(0);
  }, 60_000);

  it('revoking a connector closes its sessions and rejects its token at once', async () => {
    const h = await start();
    const provider = new MemoryProvider();
    const client = await signIn(h, provider);
    const [grant] = h.auth.listGrants();
    expect(h.auth.revokeGrant(grant!.id)).toBe(true);
    expect(h.sessionCount()).toBe(0);
    const res = await fetch(h.mcpUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${provider.saved!.access_token}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"');
    await client.close().catch(() => {});
  }, 60_000);

  it('refuses write tools to a read-only token', async () => {
    const h = await start();
    const reg = h.auth.registerClient({ client_name: 'Reader', redirect_uris: [REDIRECT] });
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const pending = await h.auth.beginAuthorization(new URLSearchParams({
      client_id: reg.client_id, redirect_uri: REDIRECT, response_type: 'code',
      code_challenge: challenge, code_challenge_method: 'S256', scope: 'sideboard:read', resource: h.mcpUrl,
    }));
    h.auth.approve(pending.code);
    const code = new URL(h.auth.pendingAuthorization(pending.code)!.redirectTo!).searchParams.get('code')!;
    const tokens = await h.auth.exchange(new URLSearchParams({
      grant_type: 'authorization_code', client_id: reg.client_id, code, code_verifier: verifier, redirect_uri: REDIRECT,
    }));
    expect(tokens.scope).toBe('sideboard:read');
    const call = await fetch(h.mcpUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_to_chat', arguments: {} } }),
    });
    expect(call.status).toBe(403);
    expect(call.headers.get('www-authenticate')).toContain('insufficient_scope');
  });

  it('rejects a browser Origin, a rebinding Host, and an off-list redirect', async () => {
    const h = await start();
    const res = await fetch(h.mcpUrl, { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' });
    expect(res.status).toBe(403);
    expect(await rawPost(h.mcpUrl, { host: 'evil.example', 'content-type': 'application/json' }, '{}')).toBe(421);
    const reg = await fetch(`${h.origin}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://evil.example/cb'] }),
    });
    expect(reg.status).toBe(400);
  });
});

describe('Sideboard MCP over HTTP: session hygiene and caps', () => {
  it('closes a session nobody used for the idle window', async () => {
    const h = await start({ sessionIdleMs: 50 });
    const client = await signIn(h);
    expect(h.sessionCount()).toBe(1);
    await new Promise((r) => setTimeout(r, 250));
    expect(h.sessionCount()).toBe(0);
    await client.close().catch(() => {});
  }, 60_000);

  it('keeps at most the per-connector session cap, closing the oldest', async () => {
    const h = await start({ maxSessionsPerGrant: 1 });
    const provider = new MemoryProvider();
    const first = await signIn(h, provider);
    const second = new Client({ name: 't', version: '0' });
    await second.connect(new StreamableHTTPClientTransport(new URL(h.mcpUrl), { authProvider: provider }));
    expect(h.sessionCount()).toBe(1);
    expect((await second.listTools()).tools.length).toBe(EXTERNAL_MCP_TOOLS.length);
    await second.close();
    await first.close().catch(() => {});
  }, 60_000);

  it('stops one connector from creating more workspaces than the cap in a day', async () => {
    const h = await start({ createWorkspaceCap: () => 1 });
    const client = await signIn(h);
    // The first call counts even though its arguments are wrong; the second is refused by the cap.
    await client.callTool({ name: 'create_workspace', arguments: {} }).catch(() => null);
    const capped = await client.callTool({ name: 'create_workspace', arguments: {} });
    expect(capped.isError).toBe(true);
    expect(JSON.stringify(capped.content)).toContain('limit 1');
    await client.close();
  }, 60_000);
});

/** A request over an edge-tunnel-like stream: no peer address, this Mac's public Host. */
function tunnelPost(h: McpHttpHandle, host: string, path: string, body: string, clientAddress?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const [client, server] = duplexPair();
    h.acceptConnection(server, clientAddress);
    const req = request({ createConnection: () => client as never, path, method: 'POST', headers: { host, 'content-type': 'application/json' } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** One raw HTTP/1.1 request line + Host, as an attacker would send it; the status line back. */
function rawRequest(port: number, target: string, host: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = tcpConnect({ host: '127.0.0.1', port }, () => sock.write(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
    let got = '';
    sock.on('data', (d) => (got += d));
    sock.on('end', () => resolve(got.split('\r\n')[0] ?? ''));
    sock.on('error', reject);
  });
}

describe('Sideboard MCP over HTTP: malformed request targets', () => {
  it('answers 400 to a target that is not a URL, on loopback and through the tunnel, and keeps serving', async () => {
    const h = await start();
    const port = Number(new URL(h.origin).port);
    const host = 'm-target.mcp.example.test';
    h.setPublicOrigin(`https://${host}`);
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      for (const target of ['//', '//[', 'http://[']) {
        expect(await rawRequest(port, target, `127.0.0.1:${port}`)).toContain(' 400 ');
      }
      // The same through a tunnel socket.
      const [client, server] = duplexPair();
      h.acceptConnection(server, '203.0.113.7');
      const line = await new Promise<string>((resolve) => {
        let got = '';
        client.on('data', (d: Buffer) => {
          got += d;
          if (got.includes('\r\n')) resolve(got.split('\r\n')[0]!);
        });
        client.write(`GET // HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
      });
      expect(line).toContain(' 400 ');
      expect((await fetch(`${h.origin}/.well-known/oauth-authorization-server`)).status).toBe(200);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('Sideboard MCP over HTTP: unauthenticated floods', () => {
  const register = (h: McpHttpHandle) => fetch(`${h.origin}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Spam', redirect_uris: [REDIRECT] }),
  });

  it('answers a /register flood with 429 and Retry-After, and the store stays bounded', async () => {
    let saved: ConnectorState | null = null;
    const h = await start({ store: { load: () => null, save: (s) => { saved = s; } } });
    const statuses: number[] = [];
    let retryAfter: string | null = null;
    for (let i = 0; i < 40; i += 1) {
      const res = await register(h);
      statuses.push(res.status);
      if (res.status === 429) retryAfter = res.headers.get('retry-after');
    }
    expect(statuses.filter((s) => s === 201)).toHaveLength(OAUTH_RATE.perSource.burst);
    expect(statuses.filter((s) => s === 429)).toHaveLength(40 - OAUTH_RATE.perSource.burst);
    expect(Number(retryAfter)).toBeGreaterThan(0);
    expect(saved!.clients).toHaveLength(OAUTH_RATE.perSource.burst);
  });

  it('refuses a /token flood with 429 before verifying anything', async () => {
    const h = await start();
    const exchange = vi.spyOn(h.auth, 'exchange');
    const statuses: number[] = [];
    for (let i = 0; i < 25; i += 1) {
      const res = await fetch(`${h.origin}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=refresh_token&client_id=x&refresh_token=y',
      });
      statuses.push(res.status);
    }
    expect(statuses.filter((s) => s === 429)).toHaveLength(25 - OAUTH_RATE.perSource.burst);
    expect(exchange).toHaveBeenCalledTimes(OAUTH_RATE.perSource.burst);
  });

  it('turns an /authorize flood into at most the per-client cap of approval cards', async () => {
    const cards: string[] = [];
    const h = await start({ onPending: (p) => cards.push(p.code) });
    const reg = h.auth.registerClient({ client_name: 'Flood', redirect_uris: [REDIRECT] });
    const url = new URL(`${h.origin}/authorize`);
    const query = { client_id: reg.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: 'x', code_challenge_method: 'S256' };
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    const statuses: number[] = [];
    for (let i = 0; i < 15; i += 1) statuses.push((await fetch(url, { redirect: 'manual' })).status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(CONNECTOR_LIMITS.maxPendingPerClient);
    expect(statuses.filter((s) => s === 429)).toHaveLength(15 - CONNECTOR_LIMITS.maxPendingPerClient);
    expect(cards).toHaveLength(CONNECTOR_LIMITS.maxPendingPerClient);
    expect(h.auth.listPending()).toHaveLength(CONNECTOR_LIMITS.maxPendingPerClient);
  });

  it('gives tunnel traffic (no peer address) one bucket per route for the whole public origin', async () => {
    const h = await start();
    const host = 'm-flood.mcp.example.test';
    h.setPublicOrigin(`https://${host}`);
    const body = JSON.stringify({ client_name: 'Spam', redirect_uris: [REDIRECT] });
    const statuses: number[] = [];
    for (let i = 0; i < OAUTH_RATE.perOrigin.burst + 5; i += 1) statuses.push(await tunnelPost(h, host, '/register', body));
    expect(statuses.filter((s) => s === 201)).toHaveLength(OAUTH_RATE.perOrigin.burst);
    expect(statuses.slice(-5)).toEqual([429, 429, 429, 429, 429]);
    // Other routes, and loopback, keep their own budgets.
    expect(await tunnelPost(h, host, '/token', 'grant_type=refresh_token')).not.toBe(429);
    expect((await register(h)).status).toBe(201);
  });

  it("limits each client address the edge passes on its own, before the whole public origin", async () => {
    const h = await start();
    const host = 'm-flood.mcp.example.test';
    h.setPublicOrigin(`https://${host}`);
    const body = JSON.stringify({ client_name: 'Spam', redirect_uris: [REDIRECT] });
    const flood: number[] = [];
    for (let i = 0; i < OAUTH_RATE.perSource.burst + 2; i += 1) flood.push(await tunnelPost(h, host, '/register', body, '203.0.113.7'));
    expect(flood.filter((s) => s === 201)).toHaveLength(OAUTH_RATE.perSource.burst);
    expect(flood.slice(-2)).toEqual([429, 429]);
    // Someone else signing in at the same time is not held up by that address.
    expect(await tunnelPost(h, host, '/register', body, '198.51.100.9')).toBe(201);
  });
});

describe('connector policy', () => {
  it('allows hosted assistant callbacks and loopback only', () => {
    expect(redirectAllowed('https://claude.ai/api/mcp/auth_callback', DEFAULT_REDIRECT_ALLOW)).toBe(true);
    expect(redirectAllowed('https://chatgpt.com/connector/oauth/abc123', DEFAULT_REDIRECT_ALLOW)).toBe(true);
    expect(redirectAllowed('http://localhost:6274/oauth/callback', DEFAULT_REDIRECT_ALLOW)).toBe(true);
    expect(redirectAllowed('http://claude.ai/api/mcp/auth_callback', DEFAULT_REDIRECT_ALLOW)).toBe(false);
    expect(redirectAllowed('https://claude.ai.evil.example/api/mcp/auth_callback', DEFAULT_REDIRECT_ALLOW)).toBe(false);
  });

  it('counts every tool call that is not read-only as a write', () => {
    expect(writeToolCalls({ method: 'tools/call', params: { name: 'list_board' } })).toEqual([]);
    expect(writeToolCalls({ method: 'tools/call', params: { name: 'wait_for_turn' } })).toEqual([]);
    expect(writeToolCalls([
      { method: 'tools/call', params: { name: 'send_to_chat' } },
      { method: 'tools/call', params: { name: 'not_a_tool' } },
    ])).toEqual(['send_to_chat', 'not_a_tool']);
  });
});
