import { createHash } from 'node:crypto';
import { httpFetch } from '../../http/fetch.js';
import { remoteAccountHttpOrigin } from '../../relay/account-login.js';
import type { EdgeSessionResponse } from '../../relay/edge-http.js';
import { remoteRelayUrl } from '../../remote/protocol.js';
import { loadAppSettings, type AppSettings } from '../../store/app-settings.js';
import { ensureRemoteHostCredentials } from '../../store/device-identity.js';
import type { EdgeSessionView } from './connector-ipc.js';

/** The relay said no (signed out, Mac forgotten, no public addresses): close the public address now, not at expiry. */
export class EdgeSessionRefused extends Error {
  /** `signedOut`: nothing to retry until someone signs in (which asks again by itself). */
  constructor(message: string, readonly signedOut = false) {
    super(message);
  }
}

/**
 * Who a session speaks for: the relay, the account, and this Mac. A change
 * (sign-out, another account, a relay switch, a new device id) means the
 * open tunnel belongs to someone else. Hashed so the token is not kept around.
 */
export function edgeSessionKey(integrations: AppSettings['integrations']): string {
  const parts = [remoteRelayUrl(integrations.remoteRelayUrl), integrations.remoteAccountToken?.trim() ?? '', integrations.slackDeviceId ?? ''];
  return createHash('sha256').update(parts.join('\n')).digest('hex');
}

/**
 * Ask the relay this Mac signs in to (Settings → Remote) for its public MCP
 * hostname and a short-lived edge credential. Runs in the process that holds
 * the host secret (desktop main or `sideboard serve`); only the result goes to
 * the HTTP child.
 */
export async function fetchEdgeSession(): Promise<EdgeSessionView> {
  const settings = loadAppSettings();
  const accountToken = settings.integrations.remoteAccountToken?.trim();
  if (!accountToken) throw new EdgeSessionRefused('Sign in under Settings → Remote → Phone sign-in first.', true);
  const creds = ensureRemoteHostCredentials(settings);
  const relayOrigin = remoteAccountHttpOrigin(remoteRelayUrl(settings.integrations.remoteRelayUrl));
  const res = await httpFetch(`${relayOrigin}/mcp-edge/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accountToken, deviceId: creds.deviceId, deviceLabel: creds.deviceLabel, hostSecret: creds.hostSecret }),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) throw new EdgeSessionRefused('This relay does not offer public addresses for assistants.');
  const body = (await res.json().catch(() => null)) as (EdgeSessionResponse & { error?: string }) | null;
  if (!res.ok || !body?.credential) {
    const message = body?.error ?? `The relay answered HTTP ${res.status}.`;
    // 4xx: the relay will not vouch for this Mac. 5xx: it is having trouble; the current credential still holds.
    throw res.status >= 400 && res.status < 500 ? new EdgeSessionRefused(message) : new Error(message);
  }
  return { ...body, relayOrigin };
}
