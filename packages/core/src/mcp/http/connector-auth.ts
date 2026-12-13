import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

/**
 * SPIKE (not wired into the app): the OAuth 2.1 authorization server a cloud
 * assistant (claude.ai, ChatGPT, Claude Duet, OpenAI dots) signs in against
 * before it may call Sideboard's MCP over HTTP. It runs on the Mac, next to
 * the MCP server, so a relay in front of it only forwards TLS bytes.
 *
 * - Clients register with RFC 7591 DCR (no secret, `token_endpoint_auth_method: none`).
 * - Every authorization waits for the person: `/authorize` shows a short code,
 *   and nothing is issued until `approve(code)` runs on the Mac (or the phone).
 * - Codes need PKCE S256. Tokens are opaque, stored hashed, bound to one
 *   resource (RFC 8707 audience) and one grant. Revoking a grant kills every
 *   token and session it issued at once.
 * State is in memory for the spike; a real build persists grants (hashes only).
 */

export const CONNECTOR_SCOPES = ['sideboard:read', 'sideboard:write'] as const;
export type ConnectorScope = (typeof CONNECTOR_SCOPES)[number];

const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 60 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000;

/** Hosted assistants' OAuth callbacks, plus loopback for Claude Code / the Inspector. */
export const DEFAULT_REDIRECT_ALLOW: readonly string[] = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
  'https://chatgpt.com/connector_platform_oauth_redirect',
  'https://chatgpt.com/connector/oauth/*',
];

export type RegisteredClient = {
  client_id: string;
  client_id_issued_at: number;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: 'none';
  grant_types: string[];
  response_types: string[];
};

export type PendingAuthorization = {
  /** Short code the browser page shows and the person matches on the Mac. */
  code: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  /** What the consent card shows: where the code will be sent. */
  redirectHost: string;
  state?: string;
  scopes: ConnectorScope[];
  codeChallenge: string;
  resource: string;
  createdAt: number;
  status: 'pending' | 'approved' | 'denied';
  /** Set once approved: the URL the waiting browser page continues to. */
  redirectTo?: string;
};

export type ConnectorGrant = {
  id: string;
  clientId: string;
  clientName: string;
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

export class OAuthError extends Error {
  constructor(
    readonly error: string,
    description: string,
    readonly status = 400,
  ) {
    super(description);
  }
  toJSON(): { error: string; error_description: string } {
    return { error: this.error, error_description: this.message };
  }
}

type TokenRow = { grantId: string; scopes: ConnectorScope[]; expiresAt: number; kind: 'access' | 'refresh' };
type CodeRow = { grantId: string; clientId: string; redirectUri: string; challenge: string; resource: string; expiresAt: number };

const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const opaque = (): string => randomBytes(32).toString('base64url');

function shortCode(): string {
  // Crockford-ish, no 0/O/1/I: the person reads it off one screen and matches another.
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

function isLoopbackRedirect(uri: URL): boolean {
  return uri.protocol === 'http:' && (uri.hostname === '127.0.0.1' || uri.hostname === 'localhost' || uri.hostname === '[::1]');
}

export function redirectAllowed(raw: string, allow: readonly string[]): boolean {
  let uri: URL;
  try {
    uri = new URL(raw);
  } catch {
    return false;
  }
  if (uri.hash) return false;
  if (isLoopbackRedirect(uri)) return true;
  if (uri.protocol !== 'https:') return false;
  const bare = `${uri.origin}${uri.pathname}`;
  return allow.some((rule) => (rule.endsWith('/*') ? bare.startsWith(rule.slice(0, -1)) : bare === rule));
}

function parseScopes(raw: string | undefined | null): ConnectorScope[] {
  if (!raw?.trim()) return [...CONNECTOR_SCOPES];
  const asked = raw.split(/\s+/).filter(Boolean);
  const known = asked.filter((s): s is ConnectorScope => (CONNECTOR_SCOPES as readonly string[]).includes(s));
  if (known.length === 0) throw new OAuthError('invalid_scope', `Supported scopes: ${CONNECTOR_SCOPES.join(' ')}`);
  return known;
}

export type ConnectorAuthOptions = {
  /** Canonical MCP resource URL (RFC 8707); tokens are only valid for it. */
  resource: string;
  redirectAllow?: readonly string[];
  /** Called when an assistant asks for access. The Mac / phone shows a Needs you card. */
  onPending?: (pending: PendingAuthorization) => void;
  /** Called after a grant is revoked so the HTTP layer can close its sessions. */
  onRevoked?: (grantId: string) => void;
  now?: () => number;
};

export class ConnectorAuth {
  readonly resource: string;
  private readonly redirectAllow: readonly string[];
  private readonly now: () => number;
  private readonly clients = new Map<string, RegisteredClient>();
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly codes = new Map<string, CodeRow>();
  private readonly tokens = new Map<string, TokenRow>();
  private readonly grants = new Map<string, ConnectorGrant>();

  constructor(private readonly opts: ConnectorAuthOptions) {
    this.resource = opts.resource;
    this.redirectAllow = opts.redirectAllow ?? DEFAULT_REDIRECT_ALLOW;
    this.now = opts.now ?? Date.now;
  }

  /** RFC 7591. Public clients only; every redirect must be on the allowlist. */
  registerClient(body: Record<string, unknown>): RegisteredClient {
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u): u is string => typeof u === 'string') : [];
    if (uris.length === 0) throw new OAuthError('invalid_redirect_uri', 'redirect_uris is required');
    const bad = uris.find((u) => !redirectAllowed(u, this.redirectAllow));
    if (bad) throw new OAuthError('invalid_redirect_uri', `Redirect not allowed: ${bad}`);
    const method = body.token_endpoint_auth_method;
    if (method !== undefined && method !== 'none') {
      throw new OAuthError('invalid_client_metadata', 'Only public clients (token_endpoint_auth_method "none") are supported');
    }
    const name = typeof body.client_name === 'string' && body.client_name.trim() ? body.client_name.trim().slice(0, 80) : 'Unnamed app';
    const client: RegisteredClient = {
      client_id: randomUUID(),
      client_id_issued_at: Math.floor(this.now() / 1000),
      client_name: name,
      redirect_uris: uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    };
    this.clients.set(client.client_id, client);
    return client;
  }

  getClient(clientId: string): RegisteredClient | undefined {
    return this.clients.get(clientId);
  }

  /**
   * Validate `/authorize` and park it until the person decides. Errors that
   * must not redirect (unknown client, bad redirect) throw; the rest are
   * returned to the client's redirect per RFC 6749 §4.1.2.1.
   */
  beginAuthorization(query: URLSearchParams): PendingAuthorization {
    const client = this.clients.get(query.get('client_id') ?? '');
    if (!client) throw new OAuthError('invalid_client', 'Unknown client_id');
    const redirectUri = query.get('redirect_uri') ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0]! : '');
    if (!client.redirect_uris.includes(redirectUri)) throw new OAuthError('invalid_request', 'redirect_uri does not match registration');
    if (query.get('response_type') !== 'code') throw new OAuthError('unsupported_response_type', 'response_type must be code');
    const challenge = query.get('code_challenge') ?? '';
    if (!challenge || query.get('code_challenge_method') !== 'S256') {
      throw new OAuthError('invalid_request', 'PKCE with code_challenge_method=S256 is required');
    }
    const resource = query.get('resource') ?? this.resource;
    if (resource !== this.resource) throw new OAuthError('invalid_target', `resource must be ${this.resource}`);
    const pending: PendingAuthorization = {
      code: shortCode(),
      clientId: client.client_id,
      clientName: client.client_name,
      redirectUri,
      redirectHost: new URL(redirectUri).host,
      state: query.get('state') ?? undefined,
      scopes: parseScopes(query.get('scope')),
      codeChallenge: challenge,
      resource,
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
      return undefined;
    }
    return row;
  }

  listPending(): PendingAuthorization[] {
    return [...this.pending.values()].filter((p) => p.status === 'pending' && this.pendingAuthorization(p.code));
  }

  /** The person approved on the Mac or phone: create the grant and an auth code. */
  approve(code: string, issuer: string): ConnectorGrant {
    const row = this.pendingAuthorization(code);
    if (!row || row.status !== 'pending') throw new Error(`No pending request ${code}`);
    const grant: ConnectorGrant = {
      id: randomUUID(),
      clientId: row.clientId,
      clientName: row.clientName,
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
    back.searchParams.set('iss', issuer);
    row.status = 'approved';
    row.redirectTo = back.toString();
    return grant;
  }

  deny(code: string, issuer: string): void {
    const row = this.pendingAuthorization(code);
    if (!row || row.status !== 'pending') return;
    const back = new URL(row.redirectUri);
    back.searchParams.set('error', 'access_denied');
    if (row.state) back.searchParams.set('state', row.state);
    back.searchParams.set('iss', issuer);
    row.status = 'denied';
    row.redirectTo = back.toString();
  }

  /** `/token`, grant_type=authorization_code or refresh_token. */
  exchange(form: URLSearchParams): TokenResponse {
    const grantType = form.get('grant_type');
    const client = this.clients.get(form.get('client_id') ?? '');
    if (!client) throw new OAuthError('invalid_client', 'Unknown client_id', 401);
    const resource = form.get('resource');
    if (resource && resource !== this.resource) throw new OAuthError('invalid_target', `resource must be ${this.resource}`);
    if (grantType === 'authorization_code') {
      const key = hash(form.get('code') ?? '');
      const row = this.codes.get(key);
      this.codes.delete(key); // single use, even on failure
      if (!row || row.expiresAt < this.now() || row.clientId !== client.client_id) {
        throw new OAuthError('invalid_grant', 'Code is invalid, expired, or for another client');
      }
      if ((form.get('redirect_uri') ?? row.redirectUri) !== row.redirectUri) throw new OAuthError('invalid_grant', 'redirect_uri mismatch');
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
        throw new OAuthError('invalid_grant', 'Refresh token is invalid, expired, or revoked');
      }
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
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: Math.floor(ACCESS_TTL_MS / 1000),
      refresh_token: refresh,
      scope: scopes.join(' '),
    };
  }

  /** Bearer check on every MCP request. Null = 401. */
  verify(token: string): VerifiedToken | null {
    const row = this.tokens.get(hash(token));
    if (!row || row.kind !== 'access' || row.expiresAt < this.now()) return null;
    const grant = this.grants.get(row.grantId);
    if (!grant || grant.resource !== this.resource) return null;
    grant.lastUsedAt = this.now();
    return { grant, scopes: row.scopes, expiresAt: row.expiresAt };
  }

  listGrants(): ConnectorGrant[] {
    return [...this.grants.values()];
  }

  /** Settings → Remote → Revoke: every token and open session of this connector stops now. */
  revokeGrant(grantId: string): boolean {
    if (!this.grants.delete(grantId)) return false;
    for (const [key, row] of this.tokens) if (row.grantId === grantId) this.tokens.delete(key);
    for (const [key, row] of this.codes) if (row.grantId === grantId) this.codes.delete(key);
    this.opts.onRevoked?.(grantId);
    return true;
  }

  /** RFC 7009: the client signs itself out. Unknown tokens are not an error. */
  revokeToken(token: string): void {
    this.tokens.delete(hash(token));
  }
}
