/**
 * Settings → Connectors → MCP servers → Connect: Sideboard signs in to a
 * remote MCP server as an OAuth client, keeps the tokens in the vault, and
 * refreshes them before they expire. Agents never see a token: they reach the
 * server through the loopback proxy (agents/registered-mcp-proxy.ts), which
 * asks {@link mcpServerAccessToken} on every call.
 *
 * Discovery is the MCP authorization spec, through the MCP SDK's `auth()`: an
 * unauthenticated request's 401 `WWW-Authenticate` names the protected-resource
 * metadata (RFC 9728), which names the authorization server (RFC 8414). The
 * client is Sideboard's Client ID Metadata Document when the server supports
 * CIMD, otherwise a Dynamic Client Registration (RFC 7591). PKCE S256 and the
 * RFC 8707 `resource` ride every request. The person signs in in the system
 * browser; the redirect lands on a one-shot loopback listener.
 */
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  auth,
  extractWWWAuthenticateParams,
  refreshAuthorization,
  selectResourceURL,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from '@modelcontextprotocol/sdk/client/auth.js';
import { InvalidGrantError, OAuthError, ServerError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { oauthReturnPage } from '../relay/oauth-return-page.js';
import { escapeHtml } from '../slack/oauth-redirect.js';
import { listMcpServers, redactValues, type McpServerRecord } from '../store/mcp-servers.js';
import {
  clearMcpServerOAuth,
  readMcpServerOAuth,
  writeMcpServerOAuth,
  type McpOAuthErrorKind,
  type McpServerOAuthSecrets,
} from '../store/mcp-servers-oauth.js';
import { macVaultBackend, type VaultBackend } from './mcp-vault-backend.js';
import {
  assertSecureMetadata, checkSignInAddresses, type SignInAddresses,
  assertSecureUrl,
  InsecureEndpointError,
  isSecureCredentialUrl,
  secureFetch,
} from './mcp-oauth-secure.js';

/** Sideboard's Client ID Metadata Document (site/oauth/mcp-client.json). */
const MCP_OAUTH_CLIENT_METADATA_URL = 'https://www.sideboard.build/oauth/mcp-client.json';

/**
 * Preferred loopback callback port. The CIMD document lists it next to the
 * portless form, so an authorization server that matches redirects exactly
 * (not RFC 8252's any-port rule) still accepts the redirect. Busy: any port.
 */
const MCP_OAUTH_CALLBACK_PORT = 38471;

/** Refresh when the access token has less than this left. */
const MCP_OAUTH_REFRESH_SKEW_MS = 2 * 60 * 1000;
const REFRESHER_TICK_MS = 60_000;
const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;
const PROBE_TIMEOUT_MS = 15_000;

export type ConnectMcpServerOptions = {
  /** Open the authorization URL in the system browser. */
  openUrl: (url: string) => void | Promise<void>;
  signal?: AbortSignal;
  /** CIMD URL offered to servers that support it; null: always DCR. */
  clientMetadataUrl?: string | null;
  /** Loopback callback port (default {@link MCP_OAUTH_CALLBACK_PORT}, else any free port). */
  callbackPort?: number;
};

export class McpOAuthCancelledError extends Error {
  constructor() {
    super('Sign-in cancelled');
    this.name = 'McpOAuthCancelledError';
  }
}

const callbackPage = (title: string, text: string) =>
  oauthReturnPage(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>`);

type Callback = { code: string; state: string };

/** A one-shot `http://127.0.0.1:<port>/callback` listener. */
async function listenForCallback(port: number): Promise<{
  redirectUrl: string;
  result: Promise<Callback>;
  close(): void;
}> {
  let settle!: { resolve: (cb: Callback) => void; reject: (err: Error) => void };
  const result = new Promise<Callback>((resolve, reject) => {
    settle = { resolve, reject };
  });
  result.catch(() => undefined);
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || url.pathname !== '/callback') {
      res.writeHead(404).end();
      return;
    }
    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state') ?? '';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    if (error || !code) {
      const detail = url.searchParams.get('error_description') || error || 'No authorization code came back.';
      res.end(callbackPage('Sign-in failed', detail));
      settle.reject(new Error(`Sign-in failed: ${detail.slice(0, 200)}`));
      return;
    }
    res.end(callbackPage('Signed in', 'You can close this tab and return to Sideboard.'));
    settle.resolve({ code, state });
  });
  const bind = (p: number) =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(p, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
  await bind(port).catch((err: NodeJS.ErrnoException) => {
    if (port === 0 || err.code !== 'EADDRINUSE') throw err;
    return bind(0);
  });
  const { port: bound } = server.address() as AddressInfo;
  return {
    redirectUrl: `http://127.0.0.1:${bound}/callback`,
    result,
    close: () => {
      server.closeAllConnections?.();
      server.close();
    },
  };
}

/** One Connect's client state, in memory until the sign-in completes. */
class ConnectProvider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  discovery?: OAuthDiscoveryState;
  private verifier = '';
  readonly stateValue = randomBytes(24).toString('base64url');
  constructor(
    readonly redirectUrl: string,
    readonly clientMetadataUrl: string | undefined,
    private readonly open: (url: URL) => Promise<void>,
    private readonly addresses?: SignInAddresses,
  ) {}
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Sideboard',
      client_uri: 'https://www.sideboard.build',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }
  state() {
    return this.stateValue;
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
  async redirectToAuthorization(url: URL) {
    await this.open(url);
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier;
  }
  async saveDiscoveryState(state: OAuthDiscoveryState) {
    // Before any registration, code, or token leaves (the SDK awaits this): every endpoint discovery named is allowed.
    const metadata = state.authorizationServerMetadata as unknown as Record<string, unknown> | undefined;
    assertSecureMetadata(state.authorizationServerUrl, metadata);
    if (this.addresses) await checkSignInAddresses(this.addresses, state.authorizationServerUrl, metadata);
    this.discovery = state;
  }
  /** Values a thrown error must never carry to IPC or logs. */
  secretValues(code?: string): string[] {
    const secret = (this.info as { client_secret?: unknown } | undefined)?.client_secret;
    return [
      this.saved?.access_token,
      this.saved?.refresh_token,
      typeof secret === 'string' ? secret : undefined,
      this.verifier,
      code,
      this.stateValue,
    ].filter((v): v is string => typeof v === 'string' && v.length > 0);
  }
  discoveryState() {
    return this.discovery;
  }
}

/** An unauthenticated `initialize`, for the 401's `resource_metadata` and `scope`. */
async function probeChallenge(url: string, send: typeof fetch): Promise<{ resourceMetadataUrl?: URL; scope?: string }> {
  try {
    const res = await send(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'sideboard', version: '1' } },
      }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    await res.body?.cancel().catch(() => undefined);
    if (res.status !== 401) return {};
    const params = extractWWWAuthenticateParams(res);
    return {
      ...(params.resourceMetadataUrl ? { resourceMetadataUrl: params.resourceMetadataUrl } : {}),
      ...(params.scope ? { scope: params.scope } : {}),
    };
  } catch {
    // Unreachable or no 401: the SDK falls back to well-known discovery.
    return {};
  }
}

/** Stored secrets after a token response: new values over the previous sign-in's. */
function secretsFromTokens(
  tokens: OAuthTokens,
  prev: Omit<McpServerOAuthSecrets, 'accessToken'> & Partial<McpServerOAuthSecrets>,
): McpServerOAuthSecrets {
  const { refreshToken, tokenType, expiresAt: _expiresAt, scope, ...base } = prev;
  const nextRefresh = tokens.refresh_token ?? refreshToken;
  const nextScope = tokens.scope ?? scope;
  const nextType = tokens.token_type ?? tokenType;
  return {
    ...base,
    accessToken: tokens.access_token,
    ...(nextRefresh ? { refreshToken: nextRefresh } : {}),
    ...(nextType ? { tokenType: nextType } : {}),
    ...(typeof tokens.expires_in === 'number' ? { expiresAt: Date.now() + tokens.expires_in * 1000 } : {}),
    ...(nextScope ? { scope: nextScope } : {}),
  };
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Sign-in timed out.')), timeoutMs);
    const onAbort = () => reject(new McpOAuthCancelledError());
    if (signal?.aborted) onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    });
  });
}

/** The tokens and client a sign-in produced, before anything stores them. */
async function signIn(serverUrl: string, opts: ConnectMcpServerOptions, addresses?: SignInAddresses): Promise<McpServerOAuthSecrets> {
  // The access token will be sent here on every call.
  assertSecureUrl(serverUrl, 'the MCP server URL');
  await addresses?.check(serverUrl);
  const callback = await listenForCallback(opts.callbackPort ?? MCP_OAUTH_CALLBACK_PORT);
  let provider: ConnectProvider | null = null;
  let code: string | undefined;
  try {
    const cimd = opts.clientMetadataUrl === undefined ? MCP_OAUTH_CLIENT_METADATA_URL : opts.clientMetadataUrl;
    const p = (provider = new ConnectProvider(callback.redirectUrl, cimd ?? undefined, async (url) => {
      // Only a web page: never a custom scheme or file URL from server metadata.
      assertSecureUrl(url, 'the sign-in page');
      await addresses?.check(url);
      await opts.openUrl(url.toString());
    }, addresses));
    const challenge = await probeChallenge(serverUrl, addresses?.send ?? fetch);
    const fetchFn = (url: string | URL, init?: RequestInit) => secureFetch(url, init, addresses?.send);
    const run = (authorizationCode?: string) =>
      auth(p, { serverUrl, fetchFn, ...challenge, ...(authorizationCode ? { authorizationCode } : {}) });
    const first = await withAbort(run(), opts.signal, SIGN_IN_TIMEOUT_MS);
    if (first === 'REDIRECT') {
      const back = await withAbort(callback.result, opts.signal, SIGN_IN_TIMEOUT_MS);
      code = back.code;
      if (back.state !== p.stateValue) throw new Error('Sign-in failed: the state did not match.');
      await withAbort(run(back.code), opts.signal, SIGN_IN_TIMEOUT_MS);
    }
    const tokens = p.saved;
    const discovery = p.discovery;
    if (!tokens?.access_token || !p.info || !discovery) throw new Error('The server returned no access token.');
    const resource = await selectResourceURL(serverUrl, p, discovery.resourceMetadata);
    return secretsFromTokens(tokens, {
      client: p.info as McpServerOAuthSecrets['client'],
      authorizationServerUrl: String(discovery.authorizationServerUrl),
      ...(discovery.authorizationServerMetadata
        ? { metadata: discovery.authorizationServerMetadata as unknown as Record<string, unknown> }
        : {}),
      ...(resource ? { resource: resource.href } : {}),
    });
  } catch (err) {
    // Errors go to IPC and logs: an authorization server's text can echo a code, token, or client secret.
    if (err instanceof McpOAuthCancelledError || err instanceof InsecureEndpointError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(redactValues(message, provider?.secretValues(code) ?? []).slice(0, 500));
  } finally {
    callback.close();
  }
}

/**
 * Connect: discover, register (CIMD or DCR), open the browser, take the
 * loopback redirect, exchange the code (PKCE), and store the tokens. Returns
 * the list with this server connected.
 */
export async function connectMcpServer(id: string, opts: ConnectMcpServerOptions): Promise<McpServerRecord[]> {
  const record = listMcpServers().find((s) => s.id === id);
  if (!record) throw new Error('That server no longer exists.');
  if (record.transport !== 'http' || !record.url) throw new Error('Only remote servers sign in.');
  const serverUrl = record.url;
  const startVersion = record.oauth?.version ?? null;
  const secrets = await signIn(serverUrl, opts);
  if (!writeMcpServerOAuth(id, secrets, { url: serverUrl, version: startVersion })) {
    throw new Error('The server was edited, disconnected, or removed while signing in. Connect again.');
  }
  return listMcpServers();
}

/**
 * "Also in my cloud" (docs/system/self-hosted-cloud.md §6.2): a second,
 * separate sign-in to this server for the cloud host. The grant is returned,
 * never stored on this Mac, and goes to the cloud host only. A rotating
 * refresh token can be used once, so one grant shared by two hosts would sign
 * one of them out; two grants refresh independently. `addresses` is applied
 * to the server, to discovery, and to every request, redirects included.
 */
export async function signInMcpServerForCloud(id: string, opts: ConnectMcpServerOptions, addresses: SignInAddresses): Promise<{ url: string; secrets: McpServerOAuthSecrets }> {
  const record = listMcpServers().find((s) => s.id === id);
  if (!record) throw new Error('That server no longer exists.');
  if (record.transport !== 'http' || !record.url) throw new Error('Only remote servers sign in.');
  return { url: record.url, secrets: await signIn(record.url, opts, addresses) };
}

const inflight = new Map<string, Promise<string | null>>();

/** Refresh failed for a reason a retry will not fix (invalid_grant, a revoked client). */
function isTerminal(err: unknown): boolean {
  return err instanceof InsecureEndpointError || (err instanceof OAuthError && !(err instanceof ServerError));
}

/** The stored category for a refresh that failed for good. */
function failureKind(err: unknown): McpOAuthErrorKind {
  if (err instanceof InsecureEndpointError) return 'insecure';
  return err instanceof InvalidGrantError ? 'invalid_grant' : 'revoked';
}

async function refresh(
  record: McpServerRecord,
  secrets: McpServerOAuthSecrets,
  force: boolean,
  backend: VaultBackend,
): Promise<string | null> {
  // The sign-in this refresh started from: a Disconnect or newer sign-in meanwhile wins.
  const version = record.oauth!.version;
  if (!secrets.refreshToken) {
    // Nothing to refresh with: use the token until it expires or is refused.
    if (!force && (secrets.expiresAt == null || secrets.expiresAt > Date.now())) return secrets.accessToken;
    backend.markNeedsSignIn(record.id, 'expired', version);
    return null;
  }
  try {
    assertSecureMetadata(secrets.authorizationServerUrl, secrets.metadata);
    const tokens = await refreshAuthorization(secrets.authorizationServerUrl, {
      metadata: secrets.metadata as AuthorizationServerMetadata | undefined,
      clientInformation: secrets.client as OAuthClientInformationMixed,
      refreshToken: secrets.refreshToken,
      ...(secrets.resource ? { resource: new URL(secrets.resource) } : {}),
      fetchFn: (url, init) => secureFetch(url, init, backend.fetch),
    });
    const next = secretsFromTokens(tokens, secrets);
    // Disconnected, re-signed-in, edited, or removed meanwhile: drop the result.
    return backend.writeOAuth(record.id, next, { url: record.url!, version }) ? next.accessToken : null;
  } catch (err) {
    if (isTerminal(err)) {
      backend.markNeedsSignIn(record.id, failureKind(err), version);
      return null;
    }
    // Network or server trouble: keep the sign-in; use the old token while it lasts.
    return secrets.expiresAt == null || secrets.expiresAt > Date.now() ? secrets.accessToken : null;
  }
}

/**
 * The access token to send upstream, refreshed when it has less than
 * {@link MCP_OAUTH_REFRESH_SKEW_MS} left (or always, with `force`: the
 * upstream just answered 401). Null: not signed in, or it needs sign-in now.
 * One refresh per server at a time, so a rotating refresh token is used once.
 */
export async function mcpServerAccessToken(
  record: McpServerRecord,
  opts: { force?: boolean; skewMs?: number } = {},
  backend: VaultBackend = macVaultBackend,
): Promise<string | null> {
  if (record.transport !== 'http' || record.oauth?.state !== 'connected') return null;
  const secrets = backend.readOAuth(record);
  if (!secrets) return null;
  const skew = opts.skewMs ?? MCP_OAUTH_REFRESH_SKEW_MS;
  const fresh = secrets.expiresAt == null || secrets.expiresAt - Date.now() > skew;
  if (fresh && !opts.force) return secrets.accessToken;
  // Per host: the Mac's and the cloud host's grants are separate (§6.2), so neither waits on the other.
  const key = `${backend.id}:${record.id}#${record.oauth.version}`;
  let pending = inflight.get(key);
  if (!pending) {
    pending = refresh(record, secrets, opts.force === true, backend).finally(() => inflight.delete(key));
    inflight.set(key, pending);
  }
  return pending;
}

/** Disconnect: revoke at the server when it offers RFC 7009 (best effort), then forget the tokens. */
export async function disconnectMcpServer(id: string): Promise<McpServerRecord[]> {
  const record = listMcpServers().find((s) => s.id === id);
  const secrets = record ? readMcpServerOAuth(record) : null;
  // Local first: from here no proxy call, Test, or late refresh can use or restore the grant.
  const next = clearMcpServerOAuth(id);
  if (secrets) await revokeMcpGrantUpstream(secrets);
  return next;
}

/** Revoke a grant at its authorization server when it offers RFC 7009. Best effort; never throws. */
export async function revokeMcpGrantUpstream(secrets: McpServerOAuthSecrets, send?: typeof fetch): Promise<void> {
  const endpoint = secrets.metadata?.revocation_endpoint;
  if (typeof endpoint !== 'string' || !isSecureCredentialUrl(endpoint)) return;
  for (const [token, hint] of [
    [secrets.refreshToken, 'refresh_token'],
    [secrets.accessToken, 'access_token'],
  ] as const) {
    if (!token) continue;
    const body = new URLSearchParams({ token, token_type_hint: hint, client_id: secrets.client.client_id });
    await secureFetch(endpoint, { method: 'POST', body, signal: AbortSignal.timeout(5000) }, send).catch(() => undefined);
  }
}

const refreshers = new Map<string, ReturnType<typeof setInterval>>();

/**
 * Refresh every signed-in, enabled server's token before it expires, so an
 * idle server's refresh token stays alive and a dead one shows Needs sign-in
 * before an agent needs it. Idempotent; the timer does not hold the process.
 */
export function startMcpOAuthRefresher(backend: VaultBackend = macVaultBackend): () => void {
  const stop = () => {
    const timer = refreshers.get(backend.id);
    if (timer) clearInterval(timer);
    refreshers.delete(backend.id);
  };
  if (refreshers.has(backend.id)) return stop;
  const refresher = setInterval(() => {
    let servers: McpServerRecord[];
    try {
      servers = backend.list();
    } catch {
      return;
    }
    for (const s of servers) {
      if (!s.enabled || s.oauth?.state !== 'connected' || !s.oauth.expiresAt) continue;
      // Within the next tick's window: refresh now rather than race the expiry.
      // The list's expiry decides first, so a quiet tick decrypts nothing.
      const skewMs = MCP_OAUTH_REFRESH_SKEW_MS + REFRESHER_TICK_MS;
      if (Date.parse(s.oauth.expiresAt) - Date.now() > skewMs) continue;
      void mcpServerAccessToken(s, { skewMs }, backend).catch(() => undefined);
    }
  }, REFRESHER_TICK_MS);
  refresher.unref?.();
  refreshers.set(backend.id, refresher);
  return stop;
}
