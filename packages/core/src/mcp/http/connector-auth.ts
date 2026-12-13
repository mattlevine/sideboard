import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  acceptsPublicClient,
  cimdUrl,
  CONNECTOR_SCOPES,
  DEFAULT_CIMD_HOSTS,
  DEFAULT_REDIRECT_ALLOW,
  redirectAllowed,
  type ConnectorScope,
} from './connector-policy.js';
import type { ConnectorState, ConnectorStateStore, TokenRow } from './connector-store.js';
import { clientsToEvict, CONNECTOR_LIMITS, pendingCapError } from './connector-limits.js';
import { OAuthError } from './oauth-error.js';

export { CONNECTOR_SCOPES, DEFAULT_CIMD_HOSTS, DEFAULT_REDIRECT_ALLOW, cimdUrl, redirectAllowed, type ConnectorScope };
export { OAuthError };
export { connectorStatePath, fileConnectorStateStore, type ConnectorState, type ConnectorStateStore } from './connector-store.js';

/**
 * The OAuth 2.1 authorization server an outside assistant (claude.ai, ChatGPT,
 * Claude Duet, Claude Code over HTTP) signs in against before it may call
 * Sideboard's MCP over HTTP. It runs on the Mac, next to the MCP server.
 *
 * - Clients register with RFC 7591 DCR (public, `token_endpoint_auth_method: none`)
 *   or present a Client ID Metadata Document URL from a hosted assistant.
 * - Every authorization waits for the person: `/authorize` shows a short code,
 *   and nothing is issued until `approve(code)` runs on the Mac.
 * - Codes need PKCE S256. Tokens are opaque, stored hashed, bound to one
 *   resource (RFC 8707 audience) and one grant. Revoking a grant kills every
 *   token and session it issued at once.
 * Clients, grants, and token hashes persist in `remote-connectors.json`
 * (mode 0600); pending requests and auth codes stay in memory.
 */

const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 60 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000;
const CIMD_TTL_MS = 24 * 60 * 60 * 1000;
const CIMD_MAX_BYTES = 64 * 1024;

export type RegisteredClient = {
  client_id: string;
  client_id_issued_at: number;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: 'none';
  grant_types: string[];
  response_types: string[];
  /** Set for a CIMD client: the client_id is that URL, and the name is vouched for by its host. */
  metadataFetchedAt?: number;
};

export type PendingAuthorization = {
  /** Short code the browser page shows and the person matches on the Mac. */
  code: string;
  clientId: string;
  clientName: string;
  /** True when the name came from a metadata document on a known assistant's host. */
  verified: boolean;
  redirectUri: string;
  /** What the consent card shows: where the code will be sent. */
  redirectHost: string;
  state?: string;
  scopes: ConnectorScope[];
  codeChallenge: string;
  resource: string;
  /** The origin the request came in on (`iss` on the redirect). */
  issuer: string;
  createdAt: number;
  status: 'pending' | 'approved' | 'denied';
  /** Set once decided: the URL the waiting browser page continues to. */
  redirectTo?: string;
};

export type ConnectorGrant = {
  id: string;
  clientId: string;
  clientName: string;
  verified: boolean;
  redirectHost: string;
  scopes: ConnectorScope[];
  resource: string;
  createdAt: number;
  lastUsedAt?: number;
};

export type VerifiedToken = { grant: ConnectorGrant; scopes: ConnectorScope[]; expiresAt: number };

export type TokenResponse = {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
};

type CodeRow = { grantId: string; clientId: string; redirectUri: string; challenge: string; resource: string; expiresAt: number };

const isLoopbackResource = (resource: string): boolean => /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(resource);

const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const opaque = (): string => randomBytes(32).toString('base64url');

function shortCode(): string {
  // No 0/O/1/I: the person reads it off one screen and matches another.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i += 1) out += alphabet[bytes[i]! % alphabet.length];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

function s256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function parseScopes(raw: string | undefined | null): ConnectorScope[] {
  if (!raw?.trim()) return [...CONNECTOR_SCOPES];
  const asked = raw.split(/\s+/).filter(Boolean);
  const known = asked.filter((s): s is ConnectorScope => (CONNECTOR_SCOPES as readonly string[]).includes(s));
  if (known.length === 0) throw new OAuthError('invalid_scope', `Supported scopes: ${CONNECTOR_SCOPES.join(' ')}`);
  return known;
}

export type ConnectorAuthOptions = {
  /**
   * Loopback MCP resource URL (RFC 8707). A public one joins with
   * {@link ConnectorAuth.setPublicResource}; a token is valid only for the resource it was issued for.
   */
  resource: string;
  redirectAllow?: readonly string[];
  cimdHosts?: readonly string[];
  /** Fetch for CIMD documents (tests stub it). */
  fetchImpl?: typeof fetch;
  /** Where clients, grants, and token hashes persist. Default: in memory only. */
  store?: ConnectorStateStore;
  /** Called when an assistant asks for access. The Mac shows a Needs you card. */
  onPending?: (pending: PendingAuthorization) => void;
  /** Called after a pending request is approved, denied, or expires. */
  onPendingResolved?: (code: string) => void;
  /** Called after a grant is created, used for the first time in a while, or revoked. */
  onGrantsChanged?: (grants: ConnectorGrant[]) => void;
  /** Called after a grant is revoked so the HTTP layer can close its sessions. */
  onRevoked?: (grantId: string) => void;
  now?: () => number;
};

export class ConnectorAuth {
  readonly resource: string;
  /** This Mac's public `https://m-…/mcp`, once the edge connector knows it. */
  private publicResource: string | null = null;
  private readonly redirectAllow: readonly string[];
  private readonly cimdHosts: readonly string[];
  private readonly now: () => number;
  private readonly clients = new Map<string, RegisteredClient>();
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly codes = new Map<string, CodeRow>();
  private readonly tokens = new Map<string, TokenRow>();
  private readonly grants = new Map<string, ConnectorGrant>();

  constructor(private readonly opts: ConnectorAuthOptions) {
    this.resource = opts.resource;
    this.redirectAllow = opts.redirectAllow ?? DEFAULT_REDIRECT_ALLOW;
    this.cimdHosts = opts.cimdHosts ?? DEFAULT_CIMD_HOSTS;
    this.now = opts.now ?? Date.now;
    const saved = opts.store?.load();
    if (saved) {
      const now = this.now();
      for (const c of saved.clients) this.clients.set(c.client_id, c);
      // A loopback grant for another port is void: its tokens name an audience nothing serves.
      // Public-address grants stay; they apply once that address is added again.
      for (const g of saved.grants) {
        if (g.resource === this.resource || !isLoopbackResource(g.resource)) this.grants.set(g.id, g);
      }
      for (const t of saved.tokens) {
        if (t.expiresAt > now && this.grants.has(t.grantId)) {
          this.tokens.set(t.hash, { grantId: t.grantId, scopes: t.scopes, expiresAt: t.expiresAt, kind: t.kind });
        }
      }
    }
  }

  private persist(): void {
    this.pruneClients();
    if (!this.opts.store) return;
    const now = this.now();
    const tokens: ConnectorState['tokens'] = [];
    for (const [key, row] of this.tokens) {
      if (row.expiresAt > now) tokens.push({ hash: key, ...row });
      else this.tokens.delete(key);
    }
    this.opts.store.save({ v: 1, clients: [...this.clients.values()], grants: [...this.grants.values()], tokens });
  }

  private grantsChanged(): void {
    this.persist();
    this.opts.onGrantsChanged?.(this.listGrants());
  }

  /** RFC 7591. Public clients only; every redirect must be on the allowlist. */
  registerClient(body: Record<string, unknown>): RegisteredClient {
    return this.admit(this.validateMetadata(body, randomUUID()));
  }

  /** Drop unused clients (no grant, pending request, or code): a day old, or the oldest past the cap. */
  private pruneClients(incoming = 0): void {
    const inUse = new Set([...this.grants.values(), ...this.pending.values(), ...this.codes.values()].map((r) => r.clientId));
    for (const id of clientsToEvict([...this.clients.values()], inUse, this.now(), incoming)) this.clients.delete(id);
  }

  /** Store a client (DCR or CIMD), making room first. Only clients in use left: refuse. */
  private admit(client: RegisteredClient): RegisteredClient {
    if (!this.clients.has(client.client_id)) {
      this.pruneClients(1);
      if (this.clients.size >= CONNECTOR_LIMITS.maxClients) throw new OAuthError('temporarily_unavailable', 'Too many apps are registered on this Mac', 503);
    }
    this.clients.set(client.client_id, client);
    this.persist();
    return client;
  }

  /** Expire undecided requests (their Needs you cards go), stale codes, and unused clients. The HTTP server calls this every minute. */
  sweep(): void {
    for (const code of [...this.pending.keys()]) this.pendingAuthorization(code);
    for (const [key, row] of this.codes) if (row.expiresAt < this.now()) this.codes.delete(key);
    const before = this.clients.size;
    this.pruneClients();
    if (this.clients.size !== before) this.persist();
  }

  private validateMetadata(body: Record<string, unknown>, clientId: string): RegisteredClient {
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u): u is string => typeof u === 'string') : [];
    if (uris.length === 0) throw new OAuthError('invalid_redirect_uri', 'redirect_uris is required');
    const bad = uris.find((u) => !redirectAllowed(u, this.redirectAllow));
    if (bad) throw new OAuthError('invalid_redirect_uri', `Redirect not allowed: ${bad}`);
    // Negotiated down to `none` when the client supports it (the response says so).
    if (!acceptsPublicClient(body)) {
      throw new OAuthError('invalid_client_metadata', 'Only public clients (token_endpoint_auth_method "none") are supported');
    }
    const name = typeof body.client_name === 'string' && body.client_name.trim() ? body.client_name.trim().slice(0, 80) : 'Unnamed app';
    return {
      client_id: clientId,
      client_id_issued_at: Math.floor(this.now() / 1000),
      client_name: name,
      redirect_uris: uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    };
  }

  /** A registered client, or a CIMD client fetched (and cached a day) from a known assistant's host. */
  async resolveClient(clientId: string): Promise<RegisteredClient | undefined> {
    const known = this.clients.get(clientId);
    const url = cimdUrl(clientId, this.cimdHosts);
    if (known && (!url || (known.metadataFetchedAt ?? 0) > this.now() - CIMD_TTL_MS)) return known;
    if (!url) return undefined;
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    let doc: Record<string, unknown>;
    try {
      const res = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (text.length > CIMD_MAX_BYTES) throw new Error('document too large');
      doc = JSON.parse(text) as Record<string, unknown>;
    } catch (err) {
      throw new OAuthError('invalid_client', `Could not read client metadata: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (doc.client_id !== clientId) throw new OAuthError('invalid_client', 'Client metadata client_id does not match its URL');
    return this.admit({ ...this.validateMetadata(doc, clientId), metadataFetchedAt: this.now() });
  }

  getClient(clientId: string): RegisteredClient | undefined {
    return this.clients.get(clientId);
  }

  /**
   * Also serve this Mac's public `https://m-…/mcp`. Grants for any other public
   * address (the Mac got a new name) can never verify again, so they go.
   */
  setPublicResource(resource: string): void {
    this.publicResource = resource;
    for (const g of this.listGrants()) {
      if (!isLoopbackResource(g.resource) && g.resource !== resource) this.revokeGrant(g.id);
    }
  }

  private serves(resource: string): boolean {
    return resource === this.resource || resource === this.publicResource;
  }

  /**
   * Validate `/authorize` and park it until the person decides. Every error
   * throws (the page shows it); nothing is redirected before the person acts.
   * `origin` is where the request arrived; its `/mcp` is the default resource and the issuer.
   */
  async beginAuthorization(query: URLSearchParams, origin = this.resource.replace(/\/mcp$/, '')): Promise<PendingAuthorization> {
    const client = await this.resolveClient(query.get('client_id') ?? '');
    if (!client) throw new OAuthError('invalid_client', 'Unknown client_id');
    const redirectUri = query.get('redirect_uri') ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0]! : '');
    if (!client.redirect_uris.includes(redirectUri)) throw new OAuthError('invalid_request', 'redirect_uri does not match registration');
    if (query.get('response_type') !== 'code') throw new OAuthError('unsupported_response_type', 'response_type must be code');
    const challenge = query.get('code_challenge') ?? '';
    if (!challenge || query.get('code_challenge_method') !== 'S256') {
      throw new OAuthError('invalid_request', 'PKCE with code_challenge_method=S256 is required');
    }
    const expected = `${origin}/mcp`;
    const resource = query.get('resource') ?? expected;
    if (resource !== expected || !this.serves(resource)) throw new OAuthError('invalid_target', `resource must be ${expected}`);
    const scopes = parseScopes(query.get('scope'));
    for (const code of [...this.pending.keys()]) this.pendingAuthorization(code);
    const refusal = pendingCapError(this.pending.values(), client.client_id);
    if (refusal) throw refusal;
    const pending: PendingAuthorization = {
      code: shortCode(),
      clientId: client.client_id,
      clientName: client.client_name,
      verified: Boolean(client.metadataFetchedAt),
      redirectUri,
      redirectHost: new URL(redirectUri).host,
      state: query.get('state') ?? undefined,
      scopes,
      codeChallenge: challenge,
      resource,
      issuer: origin,
      createdAt: this.now(),
      status: 'pending',
    };
    this.pending.set(pending.code, pending);
    this.opts.onPending?.(pending);
    return pending;
  }

  pendingAuthorization(code: string): PendingAuthorization | undefined {
    const row = this.pending.get(code);
    if (row && this.now() - row.createdAt > PENDING_TTL_MS) {
      this.pending.delete(code);
      if (row.status === 'pending') this.opts.onPendingResolved?.(code);
      return undefined;
    }
    return row;
  }

  listPending(): PendingAuthorization[] {
    return [...this.pending.values()].filter((p) => p.status === 'pending' && this.pendingAuthorization(p.code));
  }

  /** The person approved on the Mac: create the grant and an auth code. */
  approve(code: string): ConnectorGrant {
    const row = this.pendingAuthorization(code);
    if (!row || row.status !== 'pending') throw new Error(`No pending request ${code}`);
    const grant: ConnectorGrant = {
      id: randomUUID(),
      clientId: row.clientId,
      clientName: row.clientName,
      verified: row.verified,
      redirectHost: row.redirectHost,
      scopes: row.scopes,
      resource: row.resource,
      createdAt: this.now(),
    };
    this.grants.set(grant.id, grant);
    const authCode = opaque();
    this.codes.set(hash(authCode), {
      grantId: grant.id,
      clientId: row.clientId,
      redirectUri: row.redirectUri,
      challenge: row.codeChallenge,
      resource: row.resource,
      expiresAt: this.now() + CODE_TTL_MS,
    });
    const back = new URL(row.redirectUri);
    back.searchParams.set('code', authCode);
    if (row.state) back.searchParams.set('state', row.state);
    back.searchParams.set('iss', row.issuer);
    row.status = 'approved';
    row.redirectTo = back.toString();
    this.grantsChanged();
    this.opts.onPendingResolved?.(code);
    return grant;
  }

  deny(code: string): void {
    const row = this.pendingAuthorization(code);
    if (!row || row.status !== 'pending') return;
    const back = new URL(row.redirectUri);
    back.searchParams.set('error', 'access_denied');
    if (row.state) back.searchParams.set('state', row.state);
    back.searchParams.set('iss', row.issuer);
    row.status = 'denied';
    row.redirectTo = back.toString();
    this.opts.onPendingResolved?.(code);
  }

  /** The waiting browser page collected its redirect: forget the request. */
  forgetPending(code: string): void {
    this.pending.delete(code);
  }

  /** `/token`, grant_type=authorization_code or refresh_token. */
  async exchange(form: URLSearchParams): Promise<TokenResponse> {
    const grantType = form.get('grant_type');
    const client = await this.resolveClient(form.get('client_id') ?? '');
    if (!client) throw new OAuthError('invalid_client', 'Unknown client_id', 401);
    const resource = form.get('resource');
    if (grantType === 'authorization_code') {
      const key = hash(form.get('code') ?? '');
      const row = this.codes.get(key);
      this.codes.delete(key); // single use, even on failure
      if (!row || row.expiresAt < this.now() || row.clientId !== client.client_id) {
        throw new OAuthError('invalid_grant', 'Code is invalid, expired, or for another client');
      }
      if ((form.get('redirect_uri') ?? row.redirectUri) !== row.redirectUri) throw new OAuthError('invalid_grant', 'redirect_uri mismatch');
      if (resource && resource !== row.resource) throw new OAuthError('invalid_target', `resource must be ${row.resource}`);
      const verifier = form.get('code_verifier') ?? '';
      if (!verifier || !safeEqual(s256(verifier), row.challenge)) throw new OAuthError('invalid_grant', 'PKCE verification failed');
      const grant = this.grants.get(row.grantId);
      if (!grant) throw new OAuthError('invalid_grant', 'Access was revoked');
      return this.issue(grant, grant.scopes);
    }
    if (grantType === 'refresh_token') {
      const key = hash(form.get('refresh_token') ?? '');
      const row = this.tokens.get(key);
      this.tokens.delete(key); // rotate
      const grant = row ? this.grants.get(row.grantId) : undefined;
      if (!row || row.kind !== 'refresh' || row.expiresAt < this.now() || !grant || grant.clientId !== client.client_id) {
        this.persist();
        throw new OAuthError('invalid_grant', 'Refresh token is invalid, expired, or revoked');
      }
      if (resource && resource !== grant.resource) throw new OAuthError('invalid_target', `resource must be ${grant.resource}`);
      const scopes = form.get('scope') ? parseScopes(form.get('scope')).filter((s) => row.scopes.includes(s)) : row.scopes;
      return this.issue(grant, scopes);
    }
    throw new OAuthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
  }

  private issue(grant: ConnectorGrant, scopes: ConnectorScope[]): TokenResponse {
    const access = opaque();
    const refresh = opaque();
    const now = this.now();
    this.tokens.set(hash(access), { grantId: grant.id, scopes, expiresAt: now + ACCESS_TTL_MS, kind: 'access' });
    this.tokens.set(hash(refresh), { grantId: grant.id, scopes, expiresAt: now + REFRESH_TTL_MS, kind: 'refresh' });
    this.persist();
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: Math.floor(ACCESS_TTL_MS / 1000),
      refresh_token: refresh,
      scope: scopes.join(' '),
    };
  }

  /** Bearer check on every MCP request to `resource`. Null = 401. */
  verify(token: string, resource = this.resource): VerifiedToken | null {
    const row = this.tokens.get(hash(token));
    if (!row || row.kind !== 'access' || row.expiresAt < this.now()) return null;
    const grant = this.grants.get(row.grantId);
    if (!grant || grant.resource !== resource || !this.serves(resource)) return null;
    // "Last used" is minute-grained: one write per minute per connector, not per request.
    const now = this.now();
    if (!grant.lastUsedAt || now - grant.lastUsedAt > 60_000) {
      grant.lastUsedAt = now;
      this.grantsChanged();
    }
    return { grant, scopes: row.scopes, expiresAt: row.expiresAt };
  }

  listGrants(): ConnectorGrant[] {
    return [...this.grants.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Settings → Remote → Revoke: every token and open session of this connector stops now. */
  revokeGrant(grantId: string): boolean {
    if (!this.grants.delete(grantId)) return false;
    for (const [key, row] of this.tokens) if (row.grantId === grantId) this.tokens.delete(key);
    for (const [key, row] of this.codes) if (row.grantId === grantId) this.codes.delete(key);
    this.grantsChanged();
    this.opts.onRevoked?.(grantId);
    return true;
  }

  /** RFC 7009: the client signs itself out. Unknown tokens are not an error. */
  revokeToken(token: string): void {
    if (this.tokens.delete(hash(token))) this.persist();
  }
}
