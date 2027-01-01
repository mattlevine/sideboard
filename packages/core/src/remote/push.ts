import type { CloudPushKind } from '../relay/cloud-protocol.js';
import { BAKED_REMOTE_RELAY_URL } from './protocol.js';

export const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

export type PushKind = 'needs_you' | 'finished' | 'failed';

const EXPO_TIMEOUT_MS = 15_000;

const EXPO_TOKEN = /^(?:Exponent|Expo)PushToken\[[A-Za-z0-9_-]{8,140}\]$/;

export function isExpoPushToken(value: string): boolean {
  return EXPO_TOKEN.test(value);
}

/** Push is sent only by Sideboard's relay. A LAN or custom relay has no push key. */
export function hostedPushRelay(url: string): boolean {
  try {
    return new URL(url).hostname === new URL(BAKED_REMOTE_RELAY_URL).hostname;
  } catch {
    return false;
  }
}

export function pushBody(kind: PushKind): string {
  if (kind === 'needs_you') return 'A chat needs you';
  if (kind === 'failed') return 'A chat failed';
  return 'A turn finished';
}

export type ExpoPushMessage = {
  to: string;
  title: string;
  body: string;
  data: { deviceId: string; chatId: string; kind: PushKind };
  sound: 'default';
  priority: 'high';
};

/** Alert text is a fixed sentence plus the Mac's name. No chat message is included. */
export function expoPushMessage(input: {
  to: string;
  deviceLabel: string;
  deviceId: string;
  chatId: string;
  kind: PushKind;
}): ExpoPushMessage {
  return {
    to: input.to,
    title: input.deviceLabel,
    body: pushBody(input.kind),
    data: { deviceId: input.deviceId, chatId: input.chatId, kind: input.kind },
    sound: 'default',
    priority: 'high',
  };
}

export type CloudPushMessage = Omit<ExpoPushMessage, 'data'> & { data: { cloud: string; kind: 'needs_you' | 'waiting' } };

/** The whole of what a cloud push says, by kind. Every other kind reads as `needs_you`. */
const CLOUD_SENTENCES: Partial<Record<CloudPushKind, string>> = {
  waiting: 'Your cloud is waiting. Open Sideboard to resume',
  alert: 'An automation has an alert',
  stopped: 'An automation stopped running',
  behind: 'An automation in your cloud is behind your Mac',
  version: 'Your cloud is running a new version of an automation',
  action: 'Your cloud has an action for you to check',
  unanswered: 'An alert has no response. Open it to see why',
  unanswered_cap: 'Alerts have no response: today’s model calls are used up',
  unanswered_key: 'An alert has no response: the model key was refused',
  unanswered_declined: 'An alert has no response: the model declined',
  unanswered_time: 'An alert has no response: the model did not answer in time',
  missed: 'Your cloud missed an automation check',
  removed: 'A cloud host was removed from your account',
  watch_ended: 'Your cloud stopped expecting automation checks after missing one',
  locked: 'Your cloud was locked and has stopped sending alerts',
  signed_in: 'New sign-in on your account',
  provider_added: 'A sign-in method was added to your account',
  mac_added: 'A Mac was added to your account',
  mac_removed: 'A Mac was removed from your account',
  phone_added: 'A phone was paired with your account',
  phone_off: 'A phone stopped getting alerts from your Macs',
  cloud_off: 'A phone stopped getting cloud alerts',
  cloud_phone_removed: 'A phone was removed from your cloud host',
  cloud_phone_replaced: 'A phone’s cloud alerts were moved',
};

/**
 * A push from the person's cloud host: a fixed title and sentence, and an
 * opaque id. No name, finding or count goes through Expo or Apple.
 */
export function cloudPushMessage(input: { to: string; id: string; kind: CloudPushKind }): CloudPushMessage {
  return {
    to: input.to,
    title: 'Sideboard',
    body: CLOUD_SENTENCES[input.kind] ?? 'Your cloud needs you',
    data: { cloud: input.id, kind: input.kind === 'waiting' ? 'waiting' : 'needs_you' },
    sound: 'default',
    priority: 'high',
  };
}

/** Expo took the request and turned a message down: others in it may have gone. */
export class ExpoRejected extends Error {}

/** A push failure in fixed words, for logs: Expo's own message can name the destination token. */
export function pushFailure(err: unknown): string {
  if (err instanceof ExpoRejected) return 'rejected by Expo';
  const status = err instanceof Error ? /^Expo push HTTP (\d{3})$/.exec(err.message)?.[1] : undefined;
  if (status) return `Expo HTTP ${status}`;
  return err instanceof Error && err.name === 'TimeoutError' ? 'timed out' : 'not sent';
}

export interface PushTokenStore {
  replace(token: string, deviceIds: string[]): void;
  tokens(deviceId: string): string[];
}

export class MemoryPushTokens implements PushTokenStore {
  private readonly rows = new Map<string, Set<string>>();

  replace(token: string, deviceIds: string[]): void {
    const ids = new Set(deviceIds.filter(Boolean));
    if (ids.size === 0) this.rows.delete(token);
    else this.rows.set(token, ids);
  }

  tokens(deviceId: string): string[] {
    const out: string[] = [];
    for (const [token, ids] of this.rows) {
      if (ids.has(deviceId)) out.push(token);
    }
    return out;
  }
}

export async function sendExpoPushes(
  messages: (ExpoPushMessage | CloudPushMessage)[],
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (messages.length === 0) return;
  const res = await fetchImpl(EXPO_PUSH_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(messages),
    signal: AbortSignal.timeout(EXPO_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Expo push HTTP ${res.status}`);
  const body = (await res.json().catch(() => null)) as { data?: Array<{ status?: string; message?: string }> } | null;
  const failed = body?.data?.find((row) => row.status === 'error');
  if (failed) throw new ExpoRejected(failed.message || 'Expo push rejected');
}
