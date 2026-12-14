import AsyncStorage from '@react-native-async-storage/async-storage';
import * as ExpoCrypto from 'expo-crypto';
import { setCloudRandom, generateSigningKeyPair } from '../../packages/core/src/cloud/keys';
import { CloudClient, type WebSocketLike } from '../../packages/core/src/cloud/client/cloud-client';
import { lockCloud } from '../../packages/core/src/cloud/client/client-flows';
import {
  emptyClientState,
  lockResultText,
  type CloudClientState,
  type CloudClientStore,
} from '../../packages/core/src/cloud/client/client-state';

/**
 * This phone as a client of the person's self-hosted cloud host
 * (docs/system/self-hosted-cloud.md §2.3, §2.7). The core client does the
 * work; this keeps its state in AsyncStorage (like the Mac pairings) and
 * offers the three things the phone does in S1: ask the owner Mac to add this
 * phone, show the information-only row before approval, and Lock my cloud.
 */

setCloudRandom((length) => ExpoCrypto.getRandomBytes(length));

const KEY = 'sideboard.cloud-client';
const PHONE_CONTROL_PREFIX = '\u0000sb.phone\n';

type Stored = { state: CloudClientState; deviceId: string | null; enrollPending: boolean };

let cache: Stored = { state: emptyClientState(), deviceId: null, enrollPending: false };

export async function hydratePhoneCloud(): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    if (raw) cache = { ...cache, ...(JSON.parse(raw) as Stored) };
  } catch {
    // First run, or unreadable: start empty.
  }
}

function persist(): void {
  void AsyncStorage.setItem(KEY, JSON.stringify(cache)).catch(() => undefined);
}

const store: CloudClientStore = {
  load: () => JSON.parse(JSON.stringify(cache.state)) as CloudClientState,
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
  cache = { ...cache, enrollPending: true };
  persist();
}

/** The control message for the Mac, or null when nothing is pending. */
export function pendingCloudEnrollCommand(label = 'Phone'): { type: 'prompt'; text: string } | null {
  if (!cache.enrollPending) return null;
  if (!cache.state.device) store.save({ ...cache.state, device: generateSigningKeyPair() });
  const payload = { op: 'cloud-enroll', publicKey: cache.state.device!.publicKey, label };
  return { type: 'prompt', text: PHONE_CONTROL_PREFIX + JSON.stringify(payload) };
}

/** The owner Mac answered: pin its cloud host key. True when the reply was a cloud one. */
export function applyCloudReply(control: Record<string, unknown>): boolean {
  if (control.op !== 'cloud-enrolled') return false;
  if (typeof control.deviceId !== 'string' || typeof control.hostKey !== 'string') return true;
  cache = { ...cache, deviceId: control.deviceId, enrollPending: false, state: { ...cache.state, pinnedHostKey: control.hostKey } };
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

/** Lock my cloud from the phone. Returns the two results as lines, unconfirmed warning first. */
export async function lockFromPhone(relayUrl: string, sessionTokens: string[]): Promise<string[]> {
  if (!cache.deviceId) throw new Error('This phone is not on your cloud host yet.');
  const client = new CloudClient({
    relayUrl,
    deviceId: cache.deviceId,
    credentials: { sessionTokens },
    store,
    openSocket: (url) => new WebSocket(url) as unknown as WebSocketLike,
    mode: 'enrolled',
  });
  try {
    await client.connect();
    try {
      await client.openSession(4000);
    } catch {
      // The relay half of Lock does not need the host.
    }
    return lockResultText(await lockCloud(client));
  } finally {
    client.close();
  }
}
