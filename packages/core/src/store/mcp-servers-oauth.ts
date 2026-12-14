/**
 * OAuth sign-ins for remote registered MCP servers (Settings → Connectors →
 * MCP servers → Connect). The record carries {@link McpServerOAuthState}
 * (state, version, expiry: nothing secret); the tokens, client registration,
 * and authorization-server metadata are a vault entry of their own,
 * `<id>#oauth@<version>`, written before the list flips to it and pruned
 * after, like a server's env and header values (mcp-servers.ts).
 */
import { randomBytes } from 'node:crypto';
import {
  listMcpServers,
  mcpServerSecretsPath,
  oauthVaultKey,
  pruneVault,
  readVault,
  writeMcpServers,
  type McpServerRecord,
} from './mcp-servers.js';
import { writeSecureJson } from './secure-file.js';

/**
 * Why a sign-in stopped working. Only this category and its fixed text are
 * stored or shown: an authorization server's own error text can echo a token
 * or client secret, so it never reaches the list, IPC, or Test.
 */
export type McpOAuthErrorKind = 'invalid_grant' | 'revoked' | 'expired' | 'insecure' | 'network' | 'server_error';

export const MCP_OAUTH_ERROR_TEXT: Record<McpOAuthErrorKind, string> = {
  invalid_grant: 'The server no longer accepts this sign-in (invalid_grant).',
  revoked: 'The server refused the sign-in (revoked or expired).',
  expired: 'The sign-in expired and the server issued no refresh token.',
  insecure: 'The server asked Sideboard to send credentials over plain http.',
  network: 'The authorization server could not be reached.',
  server_error: 'The authorization server returned an error.',
};

const ERROR_KINDS = new Set(Object.keys(MCP_OAUTH_ERROR_TEXT));

/**
 * A remote server's OAuth sign-in, as the list shows it. `version` names the
 * vault entry (`<id>#oauth@<version>`) that holds the tokens; nothing here is
 * a secret.
 */
export interface McpServerOAuthState {
  /** `needs-auth`: refresh failed or the token was revoked; Connect again. */
  state: 'connected' | 'needs-auth';
  version: string;
  /** ISO time the access token expires, when the server said. */
  expiresAt?: string;
  scope?: string;
  /** Why it needs sign-in: a category, and its fixed text in `error`. */
  errorKind?: McpOAuthErrorKind;
  error?: string;
  /** ISO time of the last sign-in, refresh, or failure. */
  at: string;
}

/** What the vault keeps for a signed-in remote server. Never leaves the host process. */
export interface McpServerOAuthSecrets {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  /** Epoch ms. */
  expiresAt?: number;
  scope?: string;
  /** The registered (DCR) or URL-based (CIMD) client. */
  client: { client_id: string; client_secret?: string; [key: string]: unknown };
  authorizationServerUrl: string;
  /** RFC 8414 metadata, so a refresh needs no discovery. */
  metadata?: Record<string, unknown>;
  /** RFC 8707 resource the tokens were issued for. */
  resource?: string;
}

export function normalizeOAuth(raw: unknown): McpServerOAuthState | undefined {
  const o = raw as Partial<McpServerOAuthState> | null;
  if (!o || (o.state !== 'connected' && o.state !== 'needs-auth')) return undefined;
  if (typeof o.version !== 'string' || !/^[a-f0-9]{1,32}$/.test(o.version)) return undefined;
  return {
    state: o.state,
    version: o.version,
    ...(typeof o.expiresAt === 'string' ? { expiresAt: o.expiresAt } : {}),
    ...(typeof o.scope === 'string' && o.scope ? { scope: o.scope.slice(0, 500) } : {}),
    // Only fixed text for a known category is ever kept (older files may hold a server's own words).
    ...(typeof o.errorKind === 'string' && ERROR_KINDS.has(o.errorKind)
      ? { errorKind: o.errorKind, error: MCP_OAUTH_ERROR_TEXT[o.errorKind] }
      : {}),
    at: typeof o.at === 'string' ? o.at : new Date(0).toISOString(),
  };
}

export function normalizeOAuthSecrets(raw: unknown): McpServerOAuthSecrets | undefined {
  const o = raw as Partial<McpServerOAuthSecrets> | null;
  if (!o || typeof o.accessToken !== 'string' || !o.accessToken) return undefined;
  if (!o.client || typeof o.client.client_id !== 'string' || typeof o.authorizationServerUrl !== 'string') {
    return undefined;
  }
  return o as McpServerOAuthSecrets;
}

/** Entries never change under their version, so a read is cached by key (the proxy reads on every call). */
const oauthCache = new Map<string, McpServerOAuthSecrets>();

/** A signed-in server's tokens, or null (not connected, or the entry is gone). Host process only. */
export function readMcpServerOAuth(server: Pick<McpServerRecord, 'id' | 'oauth'>): McpServerOAuthSecrets | null {
  const key = oauthVaultKey(server);
  if (!key) return null;
  const cached = oauthCache.get(key);
  if (cached) return cached;
  const secrets = readVault()[key]?.oauth ?? null;
  if (secrets) {
    if (oauthCache.size > 64) oauthCache.clear();
    oauthCache.set(key, secrets);
  }
  return secrets;
}

/** Every OAuth value worth redacting from diagnostics: tokens and the client secret. */
export function mcpOAuthSecretValues(secrets: McpServerOAuthSecrets | null | undefined): string[] {
  if (!secrets) return [];
  const secret = secrets.client.client_secret;
  return [secrets.accessToken, secrets.refreshToken, typeof secret === 'string' ? secret : undefined].filter(
    (v): v is string => typeof v === 'string' && v.length > 0,
  );
}

/**
 * What a sign-in write must still find: the URL the tokens are for, and the
 * OAuth version the flow started from (`null`: no sign-in). A Disconnect,
 * another refresh, or a new Connect in between moves the version, so the
 * late result is dropped instead of resurrecting or overwriting a grant.
 */
export type McpOAuthWriteExpect = { url: string; version: string | null };

/**
 * Store a sign-in or a refresh: the tokens go to a new vault entry first, then
 * one list write points the record at it (state `connected`, the new expiry),
 * then the old entry is pruned. Compare-and-swap on `expect`: returns null
 * when the server was removed, is no longer remote, its URL changed, or its
 * OAuth version is not the one the flow started from.
 */
export function writeMcpServerOAuth(
  id: string,
  secrets: McpServerOAuthSecrets,
  expect: McpOAuthWriteExpect,
): McpServerRecord | null {
  const servers = listMcpServers();
  const current = servers.find((s) => s.id === id);
  if (!current || current.transport !== 'http' || current.url !== expect.url) return null;
  if ((current.oauth?.version ?? null) !== expect.version) return null;
  const oauth: McpServerOAuthState = {
    state: 'connected',
    version: randomBytes(8).toString('hex'),
    ...(secrets.expiresAt ? { expiresAt: new Date(secrets.expiresAt).toISOString() } : {}),
    ...(secrets.scope ? { scope: secrets.scope } : {}),
    at: new Date().toISOString(),
  };
  const record: McpServerRecord = { ...current, oauth };
  const vault = readVault();
  vault[oauthVaultKey(record)!] = { oauth: secrets };
  writeSecureJson(mcpServerSecretsPath(), vault);
  // A fresh sign-in answers an earlier "needs sign-in" Test.
  if (record.status?.state === 'needs-auth') delete record.status;
  const next = writeMcpServers(servers.map((s) => (s.id === id ? record : s)));
  pruneVault(next, vault);
  return record;
}

/**
 * Refresh failed or the token was revoked: the list shows Needs sign-in and
 * Needs you offers Reconnect. Only for the sign-in `version` that failed: a
 * Disconnect or a newer sign-in since then is left alone. The entry stays
 * until a new Connect replaces it, but the proxy and Test no longer use it.
 */
export function markMcpServerNeedsSignIn(id: string, kind: McpOAuthErrorKind, version: string): McpServerRecord[] {
  const at = new Date().toISOString();
  const servers = listMcpServers();
  const current = servers.find((s) => s.id === id);
  if (!current?.oauth || current.oauth.version !== version || current.oauth.state === 'needs-auth') return servers;
  const error = MCP_OAUTH_ERROR_TEXT[kind];
  return writeMcpServers(
    servers.map((s) =>
      s.id === id
        ? {
            ...s,
            oauth: { ...s.oauth!, state: 'needs-auth', errorKind: kind, error, at },
            status: { state: 'needs-auth', error, at },
          }
        : s,
    ),
  );
}

/** Forget the sign-in (Disconnect). The vault entry is pruned with it. */
export function clearMcpServerOAuth(id: string): McpServerRecord[] {
  const next = writeMcpServers(
    listMcpServers().map((s) => {
      if (s.id !== id) return s;
      const { oauth: _oauth, ...rest } = s;
      return rest;
    }),
  );
  pruneVault(next);
  return next;
}
