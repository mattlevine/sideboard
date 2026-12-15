import AsyncStorage from '@react-native-async-storage/async-storage';
import * as ExpoCrypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { setCloudRandom, generateSigningKeyPair } from '../../packages/core/src/cloud/keys';
import { CloudClient, type WebSocketLike } from '../../packages/core/src/cloud/client/cloud-client';
import { lockCloud, revokeSecret } from '../../packages/core/src/cloud/client/client-flows';
import { acceptCloudEnrolled } from '../../packages/core/src/remote/phone-cloud-reply';
import {
  emptyClientState,
  lockResultText,
  REVOKE_STATE_TEXT,
  type CloudClientState,
  type CloudClientStore,
} from '../../packages/core/src/cloud/client/client-state';

/**
 * This phone as a client of the person's self-hosted cloud host
 * (docs/system/self-hosted-cloud.md §2.3, §2.7). The core client does the
 * work; this keeps its state in AsyncStorage (like the Mac pairings), except
 * the device's signing key, which is in the keychain (expo-secure-store): it
 * signs Lock, revocations and approvals. This
 * offers the three things the phone does in S1: ask the owner Mac to add this
 * phone, show the information-only row before approval, and Lock my cloud.
 */

setCloudRandom((length) => ExpoCrypto.getRandomBytes(length));

const KEY = 'sideboard.cloud-client';
const SECRET_KEY = 'sideboard.cloud-client.device-secret';
const SECRET_OPTIONS: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const PHONE_CONTROL_PREFIX = '\u0000sb.phone\n';

type Stored = { state: CloudClientState; deviceId: string | null; enrollPending: boolean; requestId: string | null };

let cache: Stored = { state: emptyClientState(), deviceId: null, enrollPending: false, requestId: null };

/** The secret half last written to the keychain. */
let savedSecret: string | null = null;

export async function hydratePhoneCloud(): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    if (raw) cache = { ...cache, ...(JSON.parse(raw) as Stored) };
    const device = cache.state.device;
    if (device?.secretKey) {
      // An install from before the keychain: move the key there, then drop it from AsyncStorage.
      persist();
    } else if (device) {
      savedSecret = await SecureStore.getItemAsync(SECRET_KEY, SECRET_OPTIONS);
      // Without its secret half the key can sign nothing: start a new one (the phone is added again).
      cache = { ...cache, state: { ...cache.state, device: savedSecret ? { ...device, secretKey: savedSecret } : null } };
    }
  } catch {
    // First run, or unreadable: start empty.
  }
}

let writing: Promise<void> = Promise.resolve();

/** The keychain first, then AsyncStorage without the secret, one write at a time. */
function persist(): void {
  writing = writing
    .then(async () => {
      const secret = cache.state.device?.secretKey ?? null;
      if (secret && secret !== savedSecret) {
        await SecureStore.setItemAsync(SECRET_KEY, secret, SECRET_OPTIONS);
        savedSecret = secret;
      }
      const device = cache.state.device ? { publicKey: cache.state.device.publicKey } : cache.state.device;
      await AsyncStorage.setItem(KEY, JSON.stringify({ ...cache, state: { ...cache.state, device } }));
    })
    .catch(() => undefined);
}

const store: CloudClientStore = {
  // Fields added in later releases (the journal cursor, the outbox) start empty.
  load: () => ({ ...emptyClientState(), ...(JSON.parse(JSON.stringify(cache.state)) as CloudClientState) }),
  save: (state) => {
    cache = { ...cache, state: JSON.parse(JSON.stringify(state)) as CloudClientState };
    persist();
  },
};

export function phoneCloudEnrolledFor(): string | null {
  return cache.deviceId;
}

/** The person tapped "Add this phone": ask the next Mac this phone opens. */
export function requestCloudEnroll(): void {
  const bytes = ExpoCrypto.getRandomBytes(16);
  const requestId = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  cache = { ...cache, enrollPending: true, requestId };
  persist();
}

/** The control message for the Mac, or null when nothing is pending. */
export function pendingCloudEnrollCommand(label = 'Phone'): { type: 'prompt'; text: string } | null {
  if (!cache.enrollPending) return null;
  if (!cache.state.device) store.save({ ...cache.state, device: generateSigningKeyPair() });
  const payload = { op: 'cloud-enroll', publicKey: cache.state.device!.publicKey, label, requestId: cache.requestId };
  return { type: 'prompt', text: PHONE_CONTROL_PREFIX + JSON.stringify(payload) };
}

/**
 * The owner Mac answered. The pin is taken only from a sealed reply to this
 * phone's own pending request (core remote/phone-cloud-reply.ts). True when the message
 * was a cloud one, taken or not.
 */
export function applyCloudReply(control: Record<string, unknown>, sealed: boolean): boolean {
  if (control.op !== 'cloud-enrolled') return false;
  const next = acceptCloudEnrolled(
    { enrollPending: cache.enrollPending, requestId: cache.requestId, deviceId: cache.deviceId, pinnedHostKey: cache.state.pinnedHostKey, bootstrapKey: cache.state.bootstrapKey },
    control,
    sealed,
  );
  if (!next) return true;
  cache = { ...cache, deviceId: next.deviceId, enrollPending: false, requestId: null, state: { ...cache.state, pinnedHostKey: next.pinnedHostKey, bootstrapKey: next.bootstrapKey } };
  persist();
  return true;
}

export type PhoneCloudRow = { deviceId: string; deviceLabel: string; online: boolean; ownerBound: boolean };

/** The account's cloud host, as the relay lists it for this phone's Mac sessions. */
export function listPhoneCloud(relayUrl: string, sessionTokens: string[]): Promise<PhoneCloudRow[]> {
  return new Promise((resolve) => {
    const ws = new WebSocket(relayUrl);
    const done = (rows: PhoneCloudRow[]) => {
      clearTimeout(timer);
      ws.close();
      resolve(rows);
    };
    const timer = setTimeout(() => done([]), 8000);
    ws.onopen = () => ws.send(JSON.stringify({ type: 'cloud_list', sessionTokens }));
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as { type?: string; hosts?: PhoneCloudRow[] };
        if (msg.type === 'cloud_hosts' && Array.isArray(msg.hosts)) done(msg.hosts);
        else if (msg.type === 'error') done([]);
      } catch {
        done([]);
      }
    };
    ws.onerror = () => done([]);
  });
}

function phoneClient(relayUrl: string, sessionTokens: string[]): CloudClient {
  if (!cache.deviceId) throw new Error('This phone is not on your cloud host yet.');
  return new CloudClient({
    relayUrl,
    deviceId: cache.deviceId,
    credentials: { sessionTokens },
    store,
    openSocket: (url) => new WebSocket(url) as unknown as WebSocketLike,
    mode: 'enrolled',
    // While open, a restarted cloud host is attested from here with no tap.
    autoResume: true,
  });
}

let live: CloudClient | null = null;

/** Open (or reuse) this phone's session and list the secrets on the host, by name. */
export async function openPhoneCloud(relayUrl: string, sessionTokens: string[]): Promise<{ id: string; name: string; version: number }[]> {
  live ??= phoneClient(relayUrl, sessionTokens);
  await live.resume();
  const status = await live.request({ type: 'status' }, ['status']);
  return Array.isArray(status.secrets) ? (status.secrets as { id: string; name: string; version: number }[]) : [];
}

export function closePhoneCloud(): void {
  live?.close();
  live = null;
}

/** Revoke from the phone: one of the three states, never merged. */
export async function revokeFromPhone(relayUrl: string, sessionTokens: string[], id: string, version: number): Promise<string> {
  live ??= phoneClient(relayUrl, sessionTokens);
  const result = await revokeSecret(live, id, version);
  return REVOKE_STATE_TEXT[result.state];
}

/** Lock my cloud from the phone. Timed from the tap; the relay half never waits on a handshake. */
export async function lockFromPhone(relayUrl: string, sessionTokens: string[]): Promise<string[]> {
  const startedAt = Date.now();
  const client = live ?? phoneClient(relayUrl, sessionTokens);
  try {
    if (!client.isOpen()) await client.connect().catch(() => undefined);
    return lockResultText(await lockCloud(client, { startedAt }));
  } finally {
    closePhoneCloud();
    client.close();
  }
}
