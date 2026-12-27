import { formatFetchError } from '../http/fetch.js';
import {
  loadBrightsyConfig,
  saveBrightsyConfig,
  type BrightsyLocalConfig,
} from './config.js';

const REFRESH_SKEW_MS = 60_000;

/**
 * Token refresh and client registration run during turn setup, inside the 20s
 * `buildTurn` limit, so one request gets well under that.
 */
export const BRIGHTSY_AUTH_TIMEOUT_MS = 5_000;

/** After a request times out or rejects, fail that endpoint fast for this long. */
export const BRIGHTSY_AUTH_BACKOFF_MS = 60_000;

const backoffUntil = new Map<string, number>();

export function resetBrightsyAuthBackoff(): void {
  backoffUntil.clear();
}

/** Public OAuth 2.1 client id Sideboard registers via RFC 7591 DCR. */
export const BRIGHTSY_OAUTH_CLIENT_ID = 'sideboard';

/** Loopback redirect reserved for Sideboard Brightsy OAuth (DCR metadata). */
export const BRIGHTSY_OAUTH_REDIRECT = 'http://127.0.0.1:19850/callback';

export type BrightsyTokenGrant = {
  access_token: string;
  refresh_token?: string;
  expires_at?: number;
};

export type BrightsyOAuthClientRegistration = {
  client_id: string;
  client_secret?: string;
};

function defaultFetch(fetchImpl?: typeof fetch): typeof fetch {
  return fetchImpl ?? globalThis.fetch.bind(globalThis);
}

export function normalizeBrightsyEndpoint(endpoint?: string): string {
  return (endpoint || 'https://brightsy.ai').replace(/\/$/, '');
}

/**
 * One OAuth POST, bounded from connect through the JSON body. The race covers a
 * fetch that ignores its abort signal. Resolves null on a non-2xx answer.
 */
async function postBrightsyAuth<T>(
  endpoint: string,
  path: string,
  init: RequestInit,
  fetchImpl?: typeof fetch,
): Promise<T | null> {
  const url = `${endpoint}${path}`;
  if (Date.now() < (backoffUntil.get(endpoint) ?? 0)) {
    throw new Error(`Brightsy did not answer a moment ago; not retrying yet (${url})`);
  }
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new Error(`no response after ${BRIGHTSY_AUTH_TIMEOUT_MS}ms`));
    }, BRIGHTSY_AUTH_TIMEOUT_MS);
  });
  const request = async (): Promise<T | null> => {
    const res = await defaultFetch(fetchImpl)(url, {
      ...init,
      method: 'POST',
      signal: abort.signal,
    });
    return res.ok ? ((await res.json()) as T) : null;
  };
  try {
    return await Promise.race([request(), timedOut]);
  } catch (err) {
    backoffUntil.set(endpoint, Date.now() + BRIGHTSY_AUTH_BACKOFF_MS);
    throw new Error(formatFetchError(err, url));
  } finally {
    clearTimeout(timer);
  }
}

/** True when the access token is expired, unknown, or within 60s of expiry. */
export function brightsyAccessTokenNeedsRefresh(
  expiresAt?: number,
  now = Date.now(),
): boolean {
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= 0) {
    return true;
  }
  return now >= expiresAt - REFRESH_SKEW_MS;
}

function applyGrant(
  current: { access_token: string; refresh_token?: string; expires_at?: number },
  grant: BrightsyTokenGrant,
): { access_token: string; refresh_token?: string; expires_at?: number } {
  return {
    access_token: grant.access_token,
    refresh_token: grant.refresh_token || current.refresh_token,
    expires_at: grant.expires_at ?? current.expires_at,
  };
}

/**
 * OAuth 2.1 Dynamic Client Registration (RFC 7591) at `{endpoint}/oauth/register`.
 * Requests a stable public client (`sideboard`) so refresh_token grants keep
 * working after the access token expires — no browser reconnect.
 */
export async function registerBrightsyOAuthClient(opts: {
  endpoint: string;
  clientId?: string;
  redirectUri?: string;
  fetchImpl?: typeof fetch;
}): Promise<BrightsyOAuthClientRegistration | null> {
  const endpoint = normalizeBrightsyEndpoint(opts.endpoint);
  const clientId = (opts.clientId || BRIGHTSY_OAUTH_CLIENT_ID).trim();
  const redirectUri = opts.redirectUri || BRIGHTSY_OAUTH_REDIRECT;
  const data = await postBrightsyAuth<{ client_id?: string; client_secret?: string }>(
    endpoint,
    '/oauth/register',
    {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: clientId,
        client_name: 'Sideboard',
        description: 'Sideboard desktop Brightsy MCP client',
        redirect_uris: [redirectUri],
        scope: 'brightsy:api',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    },
    opts.fetchImpl,
  );
  if (!data) return null;
  if (!data.client_id?.trim()) return null;
  return {
    client_id: data.client_id.trim(),
    client_secret: data.client_secret?.trim() || undefined,
  };
}

/**
 * Resolve the public client id for token grants: stored DCR id, else register.
 * Falls back to {@link BRIGHTSY_OAUTH_CLIENT_ID} when registration is unavailable.
 */
export async function ensureBrightsyOAuthClientId(opts: {
  endpoint: string;
  clientId?: string;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const existing = opts.clientId?.trim();
  if (existing) return existing;
  const registered = await registerBrightsyOAuthClient({
    endpoint: opts.endpoint,
    fetchImpl: opts.fetchImpl,
  });
  return registered?.client_id || BRIGHTSY_OAUTH_CLIENT_ID;
}

/**
 * Exchange a refresh token at `{endpoint}/oauth/token`.
 * Returns null when the server rejects the grant (caller keeps the old session).
 */
export async function refreshBrightsyAccessToken(opts: {
  endpoint: string;
  refreshToken: string;
  clientId?: string;
  fetchImpl?: typeof fetch;
}): Promise<BrightsyTokenGrant | null> {
  const endpoint = normalizeBrightsyEndpoint(opts.endpoint);
  const clientId = opts.clientId?.trim() || BRIGHTSY_OAUTH_CLIENT_ID;
  const data = await postBrightsyAuth<{
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  }>(
    endpoint,
    '/oauth/token',
    {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: opts.refreshToken,
        client_id: clientId,
      }),
    },
    opts.fetchImpl,
  );
  if (!data) return null;
  if (!data.access_token) return null;
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: data.expires_in
      ? Date.now() + data.expires_in * 1000
      : undefined,
  };
}

let refreshInFlight: Promise<BrightsyLocalConfig | null> | null = null;

async function ensureBrightsyLocalConfigFreshOnce(opts?: {
  fetchImpl?: typeof fetch;
}): Promise<BrightsyLocalConfig | null> {
  let cfg: BrightsyLocalConfig;
  try {
    cfg = loadBrightsyConfig();
  } catch {
    return null;
  }

  const refreshToken = cfg.refresh_token;
  if (!refreshToken || !brightsyAccessTokenNeedsRefresh(cfg.expires_at)) {
    return cfg;
  }

  const endpoint = normalizeBrightsyEndpoint(cfg.endpoint);
  let clientId: string;
  let grant: BrightsyTokenGrant | null;
  try {
    clientId = await ensureBrightsyOAuthClientId({
      endpoint,
      clientId: cfg.oauth_client_id,
      fetchImpl: opts?.fetchImpl,
    });
    if (clientId !== cfg.oauth_client_id) {
      cfg = { ...cfg, oauth_client_id: clientId };
      saveBrightsyConfig(cfg);
    }
    grant = await refreshBrightsyAccessToken({
      endpoint,
      refreshToken,
      clientId,
      fetchImpl: opts?.fetchImpl,
    });
  } catch {
    // Brightsy unreachable: keep the stored session.
    return cfg;
  }
  if (!grant) return cfg;
  const next = { ...cfg, ...applyGrant(cfg, grant), oauth_client_id: clientId };
  saveBrightsyConfig(next);
  return next;
}

/** Refresh ~/.brightsy when a refresh token exists and the access token is stale. */
export async function ensureBrightsyLocalConfigFresh(opts?: {
  fetchImpl?: typeof fetch;
}): Promise<BrightsyLocalConfig | null> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = ensureBrightsyLocalConfigFreshOnce(opts).finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}
