import { remoteRelayUrl } from '../../remote/protocol.js';
import { loadAppSettings } from '../../store/app-settings.js';
import { ensureRemoteHostCredentials } from '../../store/device-identity.js';
import type { EdgeSessionView } from './connector-ipc.js';

/** `wss://relay.example.com/remote` → `https://relay.example.com`. */
export function relayHttpOrigin(relayUrl: string): string {
  const url = new URL(relayUrl);
  url.protocol = url.protocol === 'ws:' ? 'http:' : 'https:';
  return url.origin;
}

/**
 * Ask the relay this Mac signs in to (Settings → Remote) for its public MCP
 * hostname and a short-lived edge credential. Runs in the process that holds
 * the host secret (desktop main or `sideboard serve`); only the result goes to
 * the HTTP child.
 */
export async function fetchEdgeSession(fetchImpl: typeof fetch = fetch): Promise<EdgeSessionView> {
  const settings = loadAppSettings();
  const accountToken = settings.integrations.remoteAccountToken?.trim();
  if (!accountToken) throw new Error('Sign in under Settings → Remote → Phone sign-in first.');
  const creds = ensureRemoteHostCredentials(settings);
  const relayOrigin = relayHttpOrigin(remoteRelayUrl(settings.integrations.remoteRelayUrl));
  const res = await fetchImpl(`${relayOrigin}/mcp-edge/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accountToken, deviceId: creds.deviceId, deviceLabel: creds.deviceLabel, hostSecret: creds.hostSecret }),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) throw new Error('This relay does not offer public addresses for assistants.');
  const body = (await res.json().catch(() => null)) as (Omit<EdgeSessionView, 'relayOrigin'> & { error?: string }) | null;
  if (!res.ok || !body?.credential) throw new Error(body?.error ?? `The relay answered HTTP ${res.status}.`);
  return { ...body, relayOrigin };
}
