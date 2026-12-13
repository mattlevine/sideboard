import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cimdUrl, ConnectorAuth, DEFAULT_CIMD_HOSTS, fileConnectorStateStore, OAuthError, type ConnectorState } from './connector-auth.js';
import { CONNECTOR_LIMITS } from './connector-limits.js';

const RESOURCE = 'http://127.0.0.1:8790/mcp';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

async function signIn(auth: ConnectorAuth, clientId: string, scope?: string, redirect = REDIRECT) {
  const { verifier, challenge } = pkce();
  const pending = await auth.beginAuthorization(new URLSearchParams({
    client_id: clientId, redirect_uri: redirect, response_type: 'code', code_challenge: challenge,
    code_challenge_method: 'S256', resource: RESOURCE, ...(scope ? { scope } : {}),
  }));
  const grant = auth.approve(pending.code);
  const code = new URL(auth.pendingAuthorization(pending.code)!.redirectTo!).searchParams.get('code')!;
  const tokens = await auth.exchange(new URLSearchParams({
    grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: redirect,
  }));
  return { grant, tokens, pending };
}

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'sb-connectors-'));
  const path = join(dir, 'remote-connectors.json');
  return { path, store: fileConnectorStateStore(path) };
}

describe('ConnectorAuth', () => {
  it('keeps grants across a restart, stores only token hashes, and writes the file 0600', async () => {
    const { path, store } = tempStore();
    const first = new ConnectorAuth({ resource: RESOURCE, store });
    const client = first.registerClient({ client_name: 'Claude', redirect_uris: [REDIRECT] });
    const { tokens } = await signIn(first, client.client_id);
    const raw = readFileSync(path, 'utf8');
    expect(raw).not.toContain(tokens.access_token);
    expect(raw).not.toContain(tokens.refresh_token);
    expect(statSync(path).mode & 0o777).toBe(0o600);

    const second = new ConnectorAuth({ resource: RESOURCE, store });
    expect(second.verify(tokens.access_token)?.grant.clientName).toBe('Claude');
    expect(second.listGrants()).toHaveLength(1);
  });

  it('voids saved grants for another resource (the port changed)', async () => {
    const { store } = tempStore();
    const first = new ConnectorAuth({ resource: RESOURCE, store });
    const client = first.registerClient({ client_name: 'Claude', redirect_uris: [REDIRECT] });
    const { tokens } = await signIn(first, client.client_id);
    const moved = new ConnectorAuth({ resource: 'http://127.0.0.1:9999/mcp', store });
    expect(moved.listGrants()).toHaveLength(0);
    expect(moved.verify(tokens.access_token)).toBeNull();
  });

  it('serves one public address and drops grants for an address this Mac no longer has', async () => {
    const { store } = tempStore();
    const first = new ConnectorAuth({ resource: RESOURCE, store });
    first.setPublicResource('https://m-aaaaaaaaaaaa.mcp.example.test/mcp');
    const client = first.registerClient({ client_name: 'Claude', redirect_uris: [REDIRECT] });
    const { challenge, verifier } = pkce();
    const pending = await first.beginAuthorization(new URLSearchParams({
      client_id: client.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256',
    }), 'https://m-aaaaaaaaaaaa.mcp.example.test');
    first.approve(pending.code);
    const code = new URL(first.pendingAuthorization(pending.code)!.redirectTo!).searchParams.get('code')!;
    const tokens = await first.exchange(new URLSearchParams({ grant_type: 'authorization_code', client_id: client.client_id, code, code_verifier: verifier, redirect_uri: REDIRECT }));
    expect(first.verify(tokens.access_token, 'https://m-aaaaaaaaaaaa.mcp.example.test/mcp')).not.toBeNull();
    // A token for the public address is not valid on loopback, and vice versa.
    expect(first.verify(tokens.access_token)).toBeNull();
    // Restart: the public grant waits for its address; a new address drops it.
    const second = new ConnectorAuth({ resource: RESOURCE, store });
    expect(second.listGrants()).toHaveLength(1);
    second.setPublicResource('https://m-bbbbbbbbbbbb.mcp.example.test/mcp');
    expect(second.listGrants()).toHaveLength(0);
  });

  it('rotates refresh tokens and refuses a reused one', async () => {
    const auth = new ConnectorAuth({ resource: RESOURCE });
    const client = auth.registerClient({ client_name: 'Claude', redirect_uris: [REDIRECT] });
    const { tokens } = await signIn(auth, client.client_id);
    const next = await auth.exchange(new URLSearchParams({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token }));
    expect(auth.verify(next.access_token)).not.toBeNull();
    await expect(auth.exchange(new URLSearchParams({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token })))
      .rejects.toMatchObject({ error: 'invalid_grant' });
  });

  it('refuses a wrong PKCE verifier and a reused code', async () => {
    const auth = new ConnectorAuth({ resource: RESOURCE });
    const client = auth.registerClient({ client_name: 'Claude', redirect_uris: [REDIRECT] });
    const { challenge } = pkce();
    const pending = await auth.beginAuthorization(new URLSearchParams({
      client_id: client.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256',
    }));
    auth.approve(pending.code);
    const code = new URL(auth.pendingAuthorization(pending.code)!.redirectTo!).searchParams.get('code')!;
    const form = { grant_type: 'authorization_code', client_id: client.client_id, code, redirect_uri: REDIRECT };
    await expect(auth.exchange(new URLSearchParams({ ...form, code_verifier: 'wrong' }))).rejects.toBeInstanceOf(OAuthError);
    await expect(auth.exchange(new URLSearchParams({ ...form, code_verifier: 'wrong' }))).rejects.toMatchObject({ error: 'invalid_grant' });
  });

  it('requires PKCE S256 and the right resource', async () => {
    const auth = new ConnectorAuth({ resource: RESOURCE });
    const client = auth.registerClient({ client_name: 'Claude', redirect_uris: [REDIRECT] });
    const base = { client_id: client.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: 'x' };
    await expect(auth.beginAuthorization(new URLSearchParams({ ...base, code_challenge_method: 'plain' }))).rejects.toMatchObject({ error: 'invalid_request' });
    await expect(auth.beginAuthorization(new URLSearchParams({ ...base, code_challenge_method: 'S256', resource: 'http://other/mcp' })))
      .rejects.toMatchObject({ error: 'invalid_target' });
  });

  it('reads a Client ID Metadata Document from a known assistant host and marks the name verified', async () => {
    const clientId = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
    const fetchImpl = (async (url: string | URL) => {
      expect(String(url)).toBe(clientId);
      return new Response(JSON.stringify({ client_id: clientId, client_name: 'Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }));
    }) as typeof fetch;
    const auth = new ConnectorAuth({ resource: RESOURCE, fetchImpl });
    const { grant, tokens } = await signIn(auth, clientId);
    expect(grant.verified).toBe(true);
    expect(auth.verify(tokens.access_token)?.grant.clientName).toBe('Claude');
  });

  it("accepts ChatGPT's real metadata document and negotiates a public client with PKCE", async () => {
    const doc = JSON.parse(readFileSync(new URL('./fixtures/chatgpt-client.json', import.meta.url), 'utf8')) as Record<string, unknown> & { client_id: string; redirect_uris: string[] };
    // The shape that was rejected: a single field preferring private_key_jwt, with none also supported.
    expect(doc.token_endpoint_auth_method).toBe('private_key_jwt');
    expect(doc.token_endpoint_auth_methods_supported).toContain('none');
    const fetchImpl = (async (url: string | URL) => {
      expect(String(url)).toBe(doc.client_id);
      return new Response(JSON.stringify(doc));
    }) as typeof fetch;
    const auth = new ConnectorAuth({ resource: RESOURCE, fetchImpl });
    const client = await auth.resolveClient(doc.client_id);
    expect(client).toMatchObject({ client_name: 'ChatGPT', token_endpoint_auth_method: 'none', redirect_uris: doc.redirect_uris });
    // No client assertion at /token: PKCE alone.
    const { grant, tokens } = await signIn(auth, doc.client_id, undefined, doc.redirect_uris[0]);
    expect(grant).toMatchObject({ verified: true, clientName: 'ChatGPT', redirectHost: 'chatgpt.com' });
    expect(auth.verify(tokens.access_token)).not.toBeNull();
  });

  it('refuses a metadata document that cannot be a public client', async () => {
    const clientId = 'https://chatgpt.com/oauth/client.json';
    const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
    const doc = { client_id: clientId, redirect_uris: [redirect], token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: ['private_key_jwt'] };
    const auth = new ConnectorAuth({ resource: RESOURCE, fetchImpl: (async () => new Response(JSON.stringify(doc))) as unknown as typeof fetch });
    await expect(auth.resolveClient(clientId)).rejects.toMatchObject({ error: 'invalid_client_metadata' });
    expect(() => auth.registerClient({ redirect_uris: [redirect], token_endpoint_auth_method: 'client_secret_basic' })).toThrow(OAuthError);
  });

  it('still lets ChatGPT sign in with Dynamic Client Registration', async () => {
    const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
    const auth = new ConnectorAuth({ resource: RESOURCE });
    const client = auth.registerClient({ client_name: 'ChatGPT', redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] });
    expect(client.token_endpoint_auth_method).toBe('none');
    const { grant, tokens } = await signIn(auth, client.client_id, undefined, redirect);
    expect(grant).toMatchObject({ verified: false, redirectHost: 'chatgpt.com' });
    expect(auth.verify(tokens.access_token)?.grant.clientName).toBe('ChatGPT');
  });

  it('never fetches metadata from other hosts, and rejects a document that names another client', async () => {
    expect(cimdUrl('https://evil.example/client.json', DEFAULT_CIMD_HOSTS)).toBeNull();
    expect(cimdUrl('https://claude.ai.evil.example/x', DEFAULT_CIMD_HOSTS)).toBeNull();
    expect(cimdUrl('https://claude.ai/', DEFAULT_CIMD_HOSTS)).toBeNull();
    const clientId = 'https://chatgpt.com/oauth/client.json';
    const fetchImpl = (async () => new Response(JSON.stringify({ client_id: 'https://chatgpt.com/other', redirect_uris: [REDIRECT] }))) as unknown as typeof fetch;
    const auth = new ConnectorAuth({ resource: RESOURCE, fetchImpl });
    await expect(auth.resolveClient(clientId)).rejects.toMatchObject({ error: 'invalid_client' });
    expect(await auth.resolveClient('https://evil.example/client.json')).toBeUndefined();
  });

  it('expires a request nobody decided and tells the host', async () => {
    let now = 1_000_000;
    const resolved: string[] = [];
    const auth = new ConnectorAuth({ resource: RESOURCE, now: () => now, onPendingResolved: (c) => resolved.push(c) });
    const client = auth.registerClient({ client_name: 'Claude', redirect_uris: [REDIRECT] });
    const pending = await auth.beginAuthorization(new URLSearchParams({
      client_id: client.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: 'x', code_challenge_method: 'S256',
    }));
    now += 11 * 60 * 1000;
    expect(auth.listPending()).toEqual([]);
    expect(resolved).toEqual([pending.code]);
    expect(() => auth.approve(pending.code)).toThrow();
  });
});

describe('ConnectorAuth: bounds on unauthenticated work', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const begin = (auth: ConnectorAuth, clientId: string) => auth.beginAuthorization(new URLSearchParams({
    client_id: clientId, redirect_uri: REDIRECT, response_type: 'code', code_challenge: 'x', code_challenge_method: 'S256',
  }));

  it('keeps at most the client cap, dropping the oldest unused first and never a client with a grant', async () => {
    let now = 1_000_000_000;
    let saved: ConnectorState | null = null;
    const auth = new ConnectorAuth({ resource: RESOURCE, now: () => now, store: { load: () => null, save: (s) => { saved = s; } } });
    const granted = auth.registerClient({ client_name: 'Claude', redirect_uris: [REDIRECT] });
    await signIn(auth, granted.client_id);
    now += 1000;
    const oldestUnused = auth.registerClient({ client_name: 'Old', redirect_uris: [REDIRECT] }).client_id;
    for (let i = 0; i < CONNECTOR_LIMITS.maxClients + 50; i += 1) {
      now += 1000;
      auth.registerClient({ client_name: `Spam ${i}`, redirect_uris: [REDIRECT] });
    }
    expect(saved!.clients).toHaveLength(CONNECTOR_LIMITS.maxClients);
    expect(auth.getClient(granted.client_id)).toBeDefined();
    expect(auth.getClient(oldestUnused)).toBeUndefined();
  });

  it('caps approval cards per client and in all, refusing new ones instead of dropping a card', async () => {
    const shown: string[] = [];
    const auth = new ConnectorAuth({ resource: RESOURCE, onPending: (p) => shown.push(p.code) });
    const one = auth.registerClient({ client_name: 'One', redirect_uris: [REDIRECT] }).client_id;
    for (let i = 0; i < CONNECTOR_LIMITS.maxPendingPerClient; i += 1) await begin(auth, one);
    await expect(begin(auth, one)).rejects.toMatchObject({ error: 'temporarily_unavailable', status: 429 });
    for (let i = 0; i < 10; i += 1) {
      const other = auth.registerClient({ client_name: `App ${i}`, redirect_uris: [REDIRECT] }).client_id;
      await begin(auth, other).catch((err: unknown) => expect(err).toMatchObject({ error: 'temporarily_unavailable' }));
    }
    expect(auth.listPending()).toHaveLength(CONNECTOR_LIMITS.maxPendingTotal);
    expect(shown).toHaveLength(CONNECTOR_LIMITS.maxPendingTotal);
    // Deciding a card frees its slot.
    auth.deny(shown[0]!);
    await expect(begin(auth, one)).resolves.toMatchObject({ status: 'pending' });
  });

  it('sweeps expired approval cards and unused clients without anyone listing them', async () => {
    let now = 1_000_000_000;
    const resolved: string[] = [];
    let saved: ConnectorState | null = null;
    const auth = new ConnectorAuth({
      resource: RESOURCE, now: () => now, onPendingResolved: (c) => resolved.push(c),
      store: { load: () => null, save: (s) => { saved = s; } },
    });
    const granted = auth.registerClient({ client_name: 'Claude', redirect_uris: [REDIRECT] });
    await signIn(auth, granted.client_id);
    resolved.length = 0; // the approval above
    const unused = auth.registerClient({ client_name: 'Unused', redirect_uris: [REDIRECT] }).client_id;
    const waiting = auth.registerClient({ client_name: 'Waiting', redirect_uris: [REDIRECT] }).client_id;
    const card = await begin(auth, waiting);
    now += 11 * 60 * 1000;
    auth.sweep();
    expect(resolved).toEqual([card.code]);
    expect(auth.getClient(waiting)).toBeDefined(); // younger than a day
    now += DAY;
    auth.sweep();
    expect(auth.getClient(unused)).toBeUndefined();
    expect(auth.getClient(waiting)).toBeUndefined();
    expect(auth.getClient(granted.client_id)).toBeDefined();
    expect(saved!.clients.map((c) => c.client_id)).toEqual([granted.client_id]);
  });
});
