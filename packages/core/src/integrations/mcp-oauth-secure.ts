/**
 * Transport rules for everything a registered MCP server's OAuth sign-in
 * sends: discovery, Dynamic Client Registration, the token exchange, refresh,
 * and revocation. Credentials go only to https, or to http on loopback (local
 * fixtures and servers on this Mac). That holds for endpoints the server's own
 * metadata names, and for redirects: a POST is never redirected (it carries a
 * code, a refresh token, or a client secret), and a GET redirect is followed
 * only to another allowed URL.
 */
import { isLoopbackRedirect } from '../mcp/http/connector-policy.js';

export class InsecureEndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InsecureEndpointError';
  }
}

/** https, or http on 127.0.0.1 / localhost / [::1]. */
export function isSecureCredentialUrl(raw: string | URL): boolean {
  let url: URL;
  try {
    url = typeof raw === 'string' ? new URL(raw) : raw;
  } catch {
    return false;
  }
  return url.protocol === 'https:' || isLoopbackRedirect(url);
}

export function assertSecureUrl(raw: string | URL | undefined, what: string): void {
  if (raw != null && !isSecureCredentialUrl(raw)) {
    throw new InsecureEndpointError(`Refused: ${what} is not https. Sideboard only sends sign-in credentials over https.`);
  }
}

/** RFC 8414 endpoints that receive a credential or send the browser somewhere. */
const CREDENTIAL_ENDPOINTS = [
  'issuer',
  'authorization_endpoint',
  'token_endpoint',
  'registration_endpoint',
  'revocation_endpoint',
] as const;

/** Refuse an authorization server, or any credential endpoint its metadata names, that is not https. */
export function assertSecureMetadata(authorizationServerUrl: string | URL, metadata?: Record<string, unknown>): void {
  assertSecureUrl(authorizationServerUrl, 'the authorization server');
  for (const key of CREDENTIAL_ENDPOINTS) {
    const value = metadata?.[key];
    if (typeof value === 'string') assertSecureUrl(value, `the ${key.replace(/_/g, ' ')}`);
  }
}

/**
 * Where a sign-in may connect, beyond https. The cloud's second sign-in
 * refuses local and private addresses (self-hosted-cloud.md §23.4, M1).
 */
export interface SignInAddresses {
  /** Throws unless this URL may be used. */
  check(url: string | URL): Promise<void>;
  /** One request, to an allowed address only; a redirect is returned, not followed. */
  send: typeof fetch;
}

/** The authorization server and every endpoint its metadata names, before any of them is used. */
export async function checkSignInAddresses(addresses: SignInAddresses, authorizationServerUrl: string | URL, metadata?: Record<string, unknown>): Promise<void> {
  await addresses.check(authorizationServerUrl);
  for (const key of CREDENTIAL_ENDPOINTS) {
    const value = metadata?.[key];
    if (typeof value === 'string') await addresses.check(value);
  }
}

const MAX_REDIRECTS = 3;

/**
 * `fetch` for sign-in traffic: only allowed URLs, redirects handled by hand.
 * A redirect on anything but GET / HEAD is refused (the body holds a code,
 * a refresh token, or a client secret); a GET redirect must stay allowed.
 */
export async function secureFetch(input: string | URL, init: RequestInit = {}, send: typeof fetch = fetch): Promise<Response> {
  const method = (init.method ?? 'GET').toUpperCase();
  let url = typeof input === 'string' ? input : input.href;
  for (let hop = 0; ; hop++) {
    assertSecureUrl(url, 'a sign-in endpoint');
    const res = await send(url, { ...init, redirect: 'manual' });
    const location = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !location) return res;
    await res.body?.cancel().catch(() => undefined);
    if ((method !== 'GET' && method !== 'HEAD') || hop >= MAX_REDIRECTS) {
      throw new InsecureEndpointError('Refused: a sign-in request was redirected. Sideboard does not resend credentials.');
    }
    url = new URL(location, url).href;
  }
}
