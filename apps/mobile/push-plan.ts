import type { WebSocketLike } from '../../packages/core/src/cloud/client/cloud-client';
import { LINE_PREFIX, publicKeyFor, signLine } from '../../packages/core/src/cloud/keys';
import { cloudPushSigningBytes } from '../../packages/core/src/relay/cloud-protocol';

const EXPO_TOKEN = /^(?:Exponent|Expo)PushToken\[[A-Za-z0-9_-]{8,140}\]$/;
const HOSTED_RELAY = 'relay.sideboard.build';

export function isExpoPushToken(value: string): boolean {
  return EXPO_TOKEN.test(value);
}

/** Push is sent only by Sideboard's relay. A custom relay has no push key. */
export function hostedPushRelay(url: string): boolean {
  try {
    return new URL(url).hostname === HOSTED_RELAY;
  } catch {
    return false;
  }
}

export function sessionTokensForPush(
  desktops: Array<{ sessionToken: string; notify?: boolean }>,
): string[] {
  return desktops.filter((row) => row.notify !== false && row.sessionToken).map((row) => row.sessionToken);
}

export function parsePushData(data: unknown): { deviceId: string; chatId: string } | null {
  if (!data || typeof data !== 'object') return null;
  const row = data as { deviceId?: unknown; chatId?: unknown };
  const deviceId = typeof row.deviceId === 'string' ? row.deviceId.trim() : '';
  const chatId = typeof row.chatId === 'string' ? row.chatId.trim() : '';
  if (!deviceId || !chatId) return null;
  return { deviceId, chatId };
}

/** A push from the cloud host: a kind and an opaque id (core remote/push.ts `cloudPushMessage`). */
export function parseCloudPushData(data: unknown): { id: string; kind: 'needs_you' | 'waiting' } | null {
  if (!data || typeof data !== 'object') return null;
  const { cloud, kind } = data as { cloud?: unknown; kind?: unknown };
  if (typeof cloud !== 'string' || !cloud || (kind !== 'needs_you' && kind !== 'waiting')) return null;
  return { id: cloud, kind };
}

/**
 * What an alert does while the app is open. A cloud alert is shown: no screen
 * here lists the host's budget or cap notices, and the relay has already
 * answered "sent", so hiding it would lose it. A Mac's chat alert stays hidden.
 */
export const notificationHandler = {
  handleNotification: async (notification: { request: { content: { data?: unknown } } }) => {
    const show = parseCloudPushData(notification.request.content.data) !== null;
    return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false };
  },
};

/**
 * What to tell the relay about cloud alerts. They follow the Macs' alert
 * switches: on while this phone is on a cloud host and any Mac may alert it,
 * off once that stops being true for a host it asked before.
 */
export function cloudPushPlan(input: { enrolled: string | null; sessionTokens: string[]; asked: string | null }): { deviceId: string; on: boolean } | null {
  if (input.enrolled && input.sessionTokens.length > 0) return { deviceId: input.enrolled, on: true };
  return input.asked ? { deviceId: input.asked, on: false } : null;
}

/**
 * The phone asks the relay for its cloud host's pushes, signed with the key the
 * host enrolled: that is what binds this Expo token to that host, and removing
 * the phone ends it. Sent on its own socket, so a relay too old to know the
 * message answers nobody the app is listening to. True once the relay agreed.
 */
export function registerCloudPush(input: {
  openSocket: (url: string) => WebSocketLike;
  relayUrl: string;
  deviceId: string;
  secretKey: string;
  token: string;
  on: boolean;
  sessionTokens: string[];
  timeoutMs?: number;
}): Promise<boolean> {
  const { deviceId, token, on } = input;
  const keyId = publicKeyFor(input.secretKey);
  const sig = signLine(input.secretKey, LINE_PREFIX.push, cloudPushSigningBytes({ deviceId, token, keyId, on }));
  return new Promise((resolve) => {
    let ws: WebSocketLike;
    try {
      ws = input.openSocket(input.relayUrl);
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), input.timeoutMs ?? 8000);
    ws.addEventListener('open', () =>
      ws.send(JSON.stringify({ type: 'cloud_push_register', deviceId, token, keyId, on, sig, ...(on ? { sessionTokens: input.sessionTokens } : {}) })),
    );
    ws.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as { type?: string };
        done(msg.type === 'cloud_push_registered');
      } catch {
        done(false);
      }
    });
    ws.addEventListener('error', () => done(false));
    ws.addEventListener('close', () => done(false));
  });
}
