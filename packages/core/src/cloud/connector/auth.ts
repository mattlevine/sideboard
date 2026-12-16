import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { b64urlBytes, toB64url } from '../encoding.js';
import { acceptsPublicClient, cimdUrl, DEFAULT_CIMD_HOSTS, DEFAULT_REDIRECT_ALLOW, redirectAllowed } from '../../mcp/http/connector-policy.js';
import { assertPendingRoom, clientsToEvict, CONNECTOR_LIMITS } from '../../mcp/http/connector-limits.js';
import { OAuthError } from '../../mcp/http/oauth-error.js';
import { GRANTABLE_SCOPES, isCloudScope, SHORT_CODE_ALPHABET, type CloudScope } from './policy.js';
import { DEFAULT_DAILY_CREATES } from './policy.js';
import { ConnectorFileStore, type ConnectorClient, type ConnectorFile, type ConnectorGrant, type ConnectorToken } from './store.js';

/**
 * The OAuth 2.1 authorization server for the cloud host's assistant connector
 * (docs/system/self-hosted-cloud.md §17.1, §17.4, §17.5). It runs in the
 * trusted host process, never in the connector child: the child forwards every
 * request unchanged and decides nothing.
 *
 * It differs from the Mac's (`mcp/http/connector-auth.ts`) in who consents and
 * what a grant reaches:
 * - `/authorize` parks the request and the host raises a `connector-consent`
 *   card. Nothing is issued until a device's signed answer over exactly that
 *   request (R5) commits on the host; `decide()` is only called after that.
 * - A grant names its scopes (`cloud:read`, `cloud:write`; `cloud:transcripts`
 *   is refused before S4) and its projects.
 * - Every code exchange, refresh and bearer check asks `revoked(grantId)`,
 *   which reads the merged revocation log (§17.5), not only this store.
 */

const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 60 * 1000;
export const CONSENT_TTL_MS = 10 * 60 * 1000;
const CIMD_TTL_MS = 24 * 60 * 60 * 1000;
const CIMD_MAX_BYTES = 64 * 1024;
/** Revoked grants kept for the list (Settings → Cloud → Assistants), newest first. */
const KEEP_REVOKED = 50;

export type PendingConsent = {
  authRequestId: string;
  /** The code the browser page shows; the phone shows it among `decoys`. */
  shortCode: string;
  decoys: [string, string];
  clientId: string;
  clientName: string;
  verified: boolean;
  redirectUri: string;
  redirectHost: string;
  state?: string;
  scopes: CloudScope[];
  projects: string[];
  codeChallenge: string;
  resource: string;
  issuer: string;
  createdAt: number;
  status: 'pending' | 'approved' | 'denied' | 'expired';
  /** SHA-256 of the browser cookie that may continue this request (the cookie itself goes only to the browser). */
  waitNonceHash: string;
  redirectTo?: string;
};

export type VerifiedBearer = { grant: ConnectorGrant; scopes: CloudScope[] };

export type TokenResponse = { access_token: string; token_type: 'Bearer'; expires_in: number; refresh_token: string; scope: string };

type CodeRow = { grantId: string; clientId: string; redirectUri: string; challenge: string; resource: string; expiresAt: number };

const hash = (v: string): string => createHash('sha256').update(v).digest('hex');
const opaque = (): string => randomBytes(32).toString('base64url');

function shortCode(): string {
  const bytes = randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i += 1) out += SHORT_CODE_ALPHABET[bytes[i]! % SHORT_CODE_ALPHABET.length];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Asked scopes, or both grantable ones when none. `cloud:transcripts` before S4 is refused, not dropped. */
export function parseCloudScopes(raw: string | null | undefined): CloudScope[] {
  if (!raw?.trim()) return [...GRANTABLE_SCOPES];
  const asked = [...new Set(raw.split(/\s+/).filter(Boolean))];
  if (asked.includes('cloud:transcripts') && !GRANTABLE_SCOPES.includes('cloud:transcripts')) {
    throw new OAuthError('invalid_scope', 'cloud:transcripts is not available yet: transcripts are not served to assistants before egress rules (S4).');
  }
  const known = asked.filter(isCloudScope).filter((s) => GRANTABLE_SCOPES.includes(s));
  if (known.length === 0) throw new OAuthError('invalid_scope', `Supported scopes: ${GRANTABLE_SCOPES.join(' ')}`);
  return known;
}

export type CloudConnectorAuthOptions = {
  dir: string;
  now?: () => number;
  fetchImpl?: typeof fetch;
  redirectAllow?: readonly string[];
  cimdHosts?: readonly string[];
  /** The merged revocation log says this grant is revoked (§17.5). */
  revoked: (grantId: string) => boolean;
  /** A parked request expired, on whichever path noticed (sweep, a browser poll, a new /authorize): resolve its card. */
  onExpired?: (pending: PendingConsent) => void;
};

export class CloudConnectorAuth {
  private readonly store: ConnectorFileStore;
  private file: ConnectorFile;
  private readonly now: () => number;
  private readonly redirectAllow: readonly string[];
  private readonly cimdHosts: readonly string[];
  private readonly pending = new Map<string, PendingConsent>();
  private readonly codes = new Map<string, CodeRow>();

  constructor(private readonly opts: CloudConnectorAuthOptions) {
    this.store = new ConnectorFileStore(opts.dir);
    this.file = this.store.load(DEFAULT_DAILY_CREATES);
    this.now = opts.now ?? Date.now;
    this.redirectAllow = opts.redirectAllow ?? DEFAULT_REDIRECT_ALLOW;
    this.cimdHosts = opts.cimdHosts ?? DEFAULT_CIMD_HOSTS;
    // Requests still waiting for the person survive a restart; a decided one's code lived in memory and is gone.
    for (const p of this.file.pending ?? []) if (this.now() - p.createdAt <= CONSENT_TTL_MS) this.pending.set(p.authRequestId, { ...p, status: 'pending' });
  }

  /** Whether this browser cookie continues that request. */
  waitMatches(p: PendingConsent, cookie: string | undefined): boolean {
    return Boolean(cookie) && safeEqual(hash(cookie!), p.waitNonceHash);
  }

  get settings(): ConnectorFile['settings'] {
    return this.file.settings;
  }

  setSettings(next: ConnectorFile['settings']): void {
    this.file.settings = next;
    this.persist();
  }

  private persist(): void {
    const now = this.now();
    this.file.tokens = this.file.tokens.filter((t) => t.expiresAt > now);
    const live = this.file.grants.filter((g) => !g.revokedAt);
    const revoked = this.file.grants.filter((g) => g.revokedAt).sort((a, b) => (b.revokedAt ?? 0) - (a.revokedAt ?? 0)).slice(0, KEEP_REVOKED);
    this.file.grants = [...live, ...revoked];
    this.file.pending = [...this.pending.values()]
      .filter((p) => p.status === 'pending' && now - p.createdAt <= CONSENT_TTL_MS)
      .map(({ status: _s, redirectTo: _r, ...rest }) => rest);
    this.store.save(this.file);
  }

  // ── Grants ─────────────────────────────────────────────────────────────────

  grant(id: string): ConnectorGrant | undefined {
    return this.file.grants.find((g) => g.id === id);
  }

  listGrants(): ConnectorGrant[] {
    return [...this.file.grants].sort((a, b) => b.createdAt - a.createdAt);
  }

  /** A grant that is in this store, not marked revoked here, and not revoked by the log. */
  live(grantId: string): ConnectorGrant | null {
    const g = this.grant(grantId);
    if (!g || g.revokedAt || this.opts.revoked(grantId)) return null;
    return g;
  }

  /**
   * Revoke a grant here: its tokens and codes go, and the mark is fsynced
   * before this returns, so an acknowledgement can follow it (§17.5).
   */
  revokeGrant(grantId: string, by: string): boolean {
    const g = this.grant(grantId);
    const hadTokens = this.file.tokens.some((t) => t.grantId === grantId);
    for (const [key, row] of this.codes) if (row.grantId === grantId) this.codes.delete(key);
    if (!g || (g.revokedAt && !hadTokens)) return false;
    g.revokedAt ??= this.now();
    g.revokedBy ??= by;
    this.file.tokens = this.file.tokens.filter((t) => t.grantId !== grantId);
    this.persist();
    return true;
  }

  /** Lock: every grant is revoked and every pending request ends. Returns how many were live. */
  revokeAll(by: string): number {
    let n = 0;
    for (const g of this.file.grants) {
      if (g.revokedAt) continue;
      g.revokedAt = this.now();
      g.revokedBy = by;
      n += 1;
    }
    this.file.tokens = [];
    this.codes.clear();
    for (const p of this.pending.values()) if (p.status === 'pending') p.status = 'expired';
    this.persist();
    return n;
  }

  /** Count a create against the grant's 24-hour cap. False when the cap is reached (nothing counted). */
  takeCreate(grantId: string, cap: number): boolean {
    const g = this.grant(grantId);
    if (!g) return false;
    const recent = (g.creates ?? []).filter((t) => t > this.now() - 24 * 60 * 60 * 1000);
    if (recent.length >= cap) {
      g.creates = recent;
      return false;
    }
    g.creates = [...recent, this.now()];
    this.persist();
    return true;
  }

  // ── Clients (RFC 7591 DCR, and CIMD from allowed hosts) ─────────────────────

  registerClient(body: Record<string, unknown>): ConnectorClient {
    return this.admit(this.validateMetadata(body, randomUUID()));
  }

  private admit(client: ConnectorClient): ConnectorClient {
    if (!this.file.clients.some((c) => c.client_id === client.client_id)) {
      this.pruneClients(1);
      if (this.file.clients.length >= CONNECTOR_LIMITS.maxClients) throw new OAuthError('temporarily_unavailable', 'Too many apps are registered on this cloud host', 503);
    }
    this.file.clients = [...this.file.clients.filter((c) => c.client_id !== client.client_id), client];
    this.persist();
    return client;
  }

  private pruneClients(incoming = 0): boolean {
    const inUse = new Set([...this.file.grants.filter((g) => !g.revokedAt), ...this.pending.values(), ...this.codes.values()].map((r) => r.clientId));
    const evict = new Set(clientsToEvict(this.file.clients, inUse, this.now(), incoming));
    this.file.clients = this.file.clients.filter((c) => !evict.has(c.client_id));
    return evict.size > 0;
  }

  private validateMetadata(body: Record<string, unknown>, clientId: string): ConnectorClient {
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u): u is string => typeof u === 'string') : [];
    if (uris.length === 0) throw new OAuthError('invalid_redirect_uri', 'redirect_uris is required');
    const bad = uris.find((u) => !redirectAllowed(u, this.redirectAllow));
    if (bad) throw new OAuthError('invalid_redirect_uri', `Redirect not allowed: ${bad}`);
    if (!acceptsPublicClient(body)) throw new OAuthError('invalid_client_metadata', 'Only public clients (token_endpoint_auth_method "none") are supported');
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

  async resolveClient(clientId: string): Promise<ConnectorClient | undefined> {
    const known = this.file.clients.find((c) => c.client_id === clientId);
    const url = cimdUrl(clientId, this.cimdHosts);
    if (known && (!url || (known.metadataFetchedAt ?? 0) > this.now() - CIMD_TTL_MS)) return known;
    if (!url) return undefined;
    let doc: Record<string, unknown>;
    try {
      const res = await (this.opts.fetchImpl ?? fetch)(url, { redirect: 'error', signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } });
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

  // ── Consent ─────────────────────────────────────────────────────────────────

  /**
   * Validate `/authorize` and park it for a device's answer. `resource` must be
   * `<origin>/mcp`, the only resource this host serves. `projects` are the
   * refs the consent proposes (Settings → Cloud → Assistants).
   */
  async beginAuthorization(query: URLSearchParams, origin: string, projects: string[]): Promise<PendingConsent & { waitNonce: string }> {
    const client = await this.resolveClient(query.get('client_id') ?? '');
    if (!client) throw new OAuthError('invalid_client', 'Unknown client_id');
    const redirectUri = query.get('redirect_uri') ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0]! : '');
    if (!client.redirect_uris.includes(redirectUri)) throw new OAuthError('invalid_request', 'redirect_uri does not match registration');
    if (query.get('response_type') !== 'code') throw new OAuthError('unsupported_response_type', 'response_type must be code');
    const challenge = query.get('code_challenge') ?? '';
    // R5 signs the challenge as base64url of 32 bytes, in its one canonical spelling.
    const raw = b64urlBytes(challenge, 32);
    if (!raw || toB64url(raw) !== challenge || query.get('code_challenge_method') !== 'S256') {
      throw new OAuthError('invalid_request', 'PKCE with code_challenge_method=S256 is required');
    }
    const expected = `${origin}/mcp`;
    const resource = query.get('resource') ?? expected;
    if (resource !== expected) throw new OAuthError('invalid_target', `resource must be ${expected}`);
    const scopes = parseCloudScopes(query.get('scope'));
    if (projects.length === 0) throw new OAuthError('access_denied', 'No projects are open to assistants on this cloud host. Choose them in Settings → Cloud → Assistants.', 403);
    this.expire();
    assertPendingRoom([...this.pending.values()].filter((p) => p.status === 'pending'), client.client_id);
    const code = shortCode();
    let a = shortCode();
    let b = shortCode();
    while (a === code) a = shortCode();
    while (b === code || b === a) b = shortCode();
    const pending: PendingConsent = {
      authRequestId: `ar_${randomBytes(12).toString('base64url')}`,
      shortCode: code,
      decoys: [a, b],
      clientId: client.client_id,
      clientName: client.client_name,
      verified: Boolean(client.metadataFetchedAt),
      redirectUri,
      redirectHost: new URL(redirectUri).host,
      ...(query.get('state') ? { state: query.get('state')! } : {}),
      scopes,
      projects: [...projects],
      codeChallenge: challenge,
      resource,
      issuer: origin,
      createdAt: this.now(),
      status: 'pending',
      waitNonceHash: '',
    };
    const waitNonce = randomBytes(16).toString('base64url');
    pending.waitNonceHash = hash(waitNonce);
    this.pending.set(pending.authRequestId, pending);
    this.persist();
    return { ...pending, waitNonce };
  }

  /** Expire undecided requests. Returns the ones that expired now (their cards resolve as `expired`). */
  expire(): PendingConsent[] {
    const out: PendingConsent[] = [];
    for (const [id, p] of this.pending) {
      if (this.now() - p.createdAt <= CONSENT_TTL_MS) continue;
      if (p.status === 'pending') {
        p.status = 'expired';
        out.push(p);
      }
      this.pending.delete(id);
    }
    for (const [key, row] of this.codes) if (row.expiresAt < this.now()) this.codes.delete(key);
    if (this.pruneClients() || out.length > 0) this.persist();
    for (const p of out) this.opts.onExpired?.(p);
    return out;
  }

  consent(authRequestId: string): PendingConsent | undefined {
    const p = this.pending.get(authRequestId);
    if (p && this.now() - p.createdAt > CONSENT_TTL_MS) {
      this.expire();
      return undefined;
    }
    return p;
  }

  /**
   * A device's verified answer committed on the host (§17.4). Allow: the grant
   * is created and a code issued. Deny: the browser goes back with
   * `access_denied` and no code exists.
   */
  decide(authRequestId: string, decision: 'allow' | 'deny', by: string): ConnectorGrant | null {
    const row = this.consent(authRequestId);
    if (!row || row.status !== 'pending') return null;
    const back = new URL(row.redirectUri);
    if (decision === 'deny') {
      back.searchParams.set('error', 'access_denied');
      if (row.state) back.searchParams.set('state', row.state);
      back.searchParams.set('iss', row.issuer);
      row.status = 'denied';
      row.redirectTo = back.toString();
      this.persist();
      return null;
    }
    const grant: ConnectorGrant = {
      id: `g_${randomBytes(12).toString('base64url')}`,
      clientId: row.clientId,
      clientName: row.clientName,
      verified: row.verified,
      redirectHost: row.redirectHost,
      scopes: row.scopes,
      projects: row.projects,
      resource: row.resource,
      createdAt: this.now(),
      approvedBy: by,
    };
    this.file.grants.push(grant);
    const code = opaque();
    this.codes.set(hash(code), { grantId: grant.id, clientId: row.clientId, redirectUri: row.redirectUri, challenge: row.codeChallenge, resource: row.resource, expiresAt: this.now() + CODE_TTL_MS });
    back.searchParams.set('code', code);
    if (row.state) back.searchParams.set('state', row.state);
    back.searchParams.set('iss', row.issuer);
    row.status = 'approved';
    row.redirectTo = back.toString();
    this.persist();
    return grant;
  }

  /** The waiting browser page collected its redirect. */
  forgetConsent(authRequestId: string): void {
    if (this.pending.delete(authRequestId)) this.persist();
  }

  // ── Tokens ──────────────────────────────────────────────────────────────────

  /** `/token`. The grant is checked again after every await, at the moment tokens commit (§17.5). */
  async exchange(form: URLSearchParams): Promise<TokenResponse> {
    const grantType = form.get('grant_type');
    const client = await this.resolveClient(form.get('client_id') ?? '');
    if (!client) throw new OAuthError('invalid_client', 'Unknown client_id', 401);
    const resource = form.get('resource');
    if (grantType === 'authorization_code') {
      const key = hash(form.get('code') ?? '');
      const row = this.codes.get(key);
      this.codes.delete(key); // single use, even on failure
      if (!row || row.expiresAt < this.now() || row.clientId !== client.client_id) throw new OAuthError('invalid_grant', 'Code is invalid, expired, or for another client');
      if ((form.get('redirect_uri') ?? row.redirectUri) !== row.redirectUri) throw new OAuthError('invalid_grant', 'redirect_uri mismatch');
      if (resource && resource !== row.resource) throw new OAuthError('invalid_target', `resource must be ${row.resource}`);
      const verifier = form.get('code_verifier') ?? '';
      if (!verifier || !safeEqual(createHash('sha256').update(verifier).digest('base64url'), row.challenge)) throw new OAuthError('invalid_grant', 'PKCE verification failed');
      const grant = this.live(row.grantId);
      if (!grant) throw new OAuthError('invalid_grant', 'Access was revoked');
      return this.issue(grant, grant.scopes);
    }
    if (grantType === 'refresh_token') {
      const key = hash(form.get('refresh_token') ?? '');
      const row = this.file.tokens.find((t) => t.hash === key);
      // Validated in full before anything is consumed: a wrong resource or scope leaves the token as it was.
      const grant = row ? this.live(row.grantId) : null;
      if (!row || row.kind !== 'refresh' || row.expiresAt < this.now() || !grant || grant.clientId !== client.client_id) {
        throw new OAuthError('invalid_grant', 'Refresh token is invalid, expired, or revoked');
      }
      if (resource && resource !== grant.resource) throw new OAuthError('invalid_target', `resource must be ${grant.resource}`);
      const asked = form.get('scope') ? parseCloudScopes(form.get('scope')) : row.scopes;
      if (asked.some((s) => !row.scopes.includes(s))) throw new OAuthError('invalid_scope', 'A refresh cannot widen the grant’s scopes');
      // Rotate atomically: the old refresh token goes and the new pair arrives in one write, in memory and on disk.
      return this.issue(grant, asked, key);
    }
    throw new OAuthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
  }

  private issue(grant: ConnectorGrant, scopes: CloudScope[], replaces?: string): TokenResponse {
    const access = opaque();
    const refresh = opaque();
    const now = this.now();
    const rows: ConnectorToken[] = [
      { hash: hash(access), grantId: grant.id, scopes, expiresAt: now + ACCESS_TTL_MS, kind: 'access' },
      { hash: hash(refresh), grantId: grant.id, scopes, expiresAt: now + REFRESH_TTL_MS, kind: 'refresh' },
    ];
    this.file.tokens = [...this.file.tokens.filter((t) => t.hash !== replaces), ...rows];
    this.persist();
    return { access_token: access, token_type: 'Bearer', expires_in: Math.floor(ACCESS_TTL_MS / 1000), refresh_token: refresh, scope: scopes.join(' ') };
  }

  /** Every MCP request: the token is live, for this resource, and its grant is live in the store and the log. */
  verify(token: string, resource: string): VerifiedBearer | null {
    if (!token) return null;
    const row = this.file.tokens.find((t) => t.hash === hash(token));
    if (!row || row.kind !== 'access' || row.expiresAt < this.now()) return null;
    const grant = this.live(row.grantId);
    if (!grant || grant.resource !== resource) return null;
    const now = this.now();
    if (!grant.lastUsedAt || now - grant.lastUsedAt > 60_000) {
      grant.lastUsedAt = now;
      this.persist();
    }
    return { grant, scopes: row.scopes };
  }

  /** RFC 7009: the client signs itself out. Unknown tokens are not an error. */
  revokeToken(token: string): void {
    const before = this.file.tokens.length;
    this.file.tokens = this.file.tokens.filter((t) => t.hash !== hash(token));
    if (this.file.tokens.length !== before) this.persist();
  }
}
