import type { WebSocketLike } from '../../packages/core/src/cloud/client/cloud-client';
import { sha256B64url, utf8 } from '../../packages/core/src/cloud/encoding';
import { CLOUD_SIGN_IN } from '../../packages/core/src/relay/cloud-protocol';

/**
 * The account's cloud hosts as the relay lists them for this phone's Mac
 * pairings (docs/system/self-hosted-cloud.md §5.1). Works with every Mac off.
 */

export type PhoneCloudRow = { deviceId: string; deviceLabel: string; online: boolean; ownerBound: boolean };

const LIST_TIMEOUT_MS = 8000;

/** `refused`: the relay knows none of these credentials. Null: no usable answer (down, slow, limiting): neither is "no hosts". */
export function askCloudHosts(openSocket: (url: string) => WebSocketLike, relayUrl: string, sessionTokens: string[]): Promise<PhoneCloudRow[] | 'refused' | null> {
  return new Promise((resolve) => {
    let ws: WebSocketLike;
    try {
      ws = openSocket(relayUrl);
    } catch {
      resolve(null);
      return;
    }
    let settled = false;
    const done = (rows: PhoneCloudRow[] | 'refused' | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close();
      resolve(rows);
    };
    const timer = setTimeout(() => done(null), LIST_TIMEOUT_MS);
    ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'cloud_list', sessionTokens })));
    ws.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as { type?: string; hosts?: PhoneCloudRow[]; message?: string };
        if (msg.type === 'cloud_hosts' && Array.isArray(msg.hosts)) done(msg.hosts);
        else if (msg.type === 'error') done(msg.message === CLOUD_SIGN_IN ? 'refused' : null);
      } catch {
        done(null);
      }
    });
    ws.addEventListener('error', () => done(null));
    ws.addEventListener('close', () => done(null));
  });
}

const pairingId = (sessionToken: string): string => sha256B64url(utf8(sessionToken));

/**
 * The relay attaches with the account of the first token it knows, so the
 * pairing that owns the host goes first: another Mac on another account would
 * be told "cloud host not found" every time.
 */
export function ownerFirst(owner: string | null, sessionTokens: string[]): string[] {
  return [...sessionTokens].sort((a, b) => Number(pairingId(b) === owner) - Number(pairingId(a) === owner));
}

/** Is the recorded pairing still one of this phone's? */
export function hasPairing(owner: string | null, sessionTokens: string[]): boolean {
  return owner !== null && sessionTokens.some((t) => pairingId(t) === owner);
}

/**
 * The relay answers for one account per request, and this phone's Macs may be
 * on two. Only the pairing that owns the host can say it is gone. The others are
 * asked when the relay refuses that one (it was forgotten there), when it is not
 * known yet, or when it is no longer on this phone; then one has to answer, and
 * none may be left unheard. A timeout is never read as "not listed".
 */
export async function findOwnerPairing(
  openSocket: (url: string) => WebSocketLike,
  relayUrl: string,
  sessionTokens: string[],
  deviceId: string,
  owner: string | null,
): Promise<{ owner: string | null; listed: boolean; gone: boolean }> {
  const known = sessionTokens.find((t) => pairingId(t) === owner);
  let answered = false;
  let unheard = false;
  for (const token of known ? [known, ...sessionTokens.filter((t) => t !== known)] : sessionTokens) {
    const rows = await askCloudHosts(openSocket, relayUrl, [token]);
    if (rows === null) unheard = true;
    else if (rows !== 'refused') {
      answered = true;
      if (rows.some((r) => r.deviceId === deviceId)) return { owner: pairingId(token), listed: true, gone: false };
    }
    // The owner's word, or its silence, settles it.
    if (token === known && rows !== 'refused') break;
  }
  return { owner, listed: false, gone: answered && !unheard };
}
