import type { WebSocketLike } from '../../packages/core/src/cloud/client/cloud-client';
import { emptyClientState, type CloudClientState } from '../../packages/core/src/cloud/client/client-state';
import type { PhoneCloudCache } from '../../packages/core/src/remote/phone-cloud-reply';
import type { PhoneMirrorCache, PhoneMirrorStorage } from './phone-cloud-mirror';
import type { PhoneCloudNotice } from './phone-cloud-view';

/** What phone-cloud-core.ts is given, and keeps in AsyncStorage (the signing key is in the keychain). */

export type PhoneCloudDeps = {
  /** AsyncStorage: everything but the signing key. */
  storage: PhoneMirrorStorage;
  /** The keychain: the signing key only. */
  secure: { getItem(key: string): Promise<string | null>; setItem(key: string, value: string): Promise<void> };
  randomBytes(length: number): Uint8Array;
  openSocket(url: string): WebSocketLike;
  now?: () => number;
  /** For a test: how long a new workspace's create waits for its answer. */
  createWaitMs?: number;
};

export type Stored = {
  state: CloudClientState;
  deviceId: string | null;
  hostLabel: string;
  enrollPending: boolean;
  requestId: string | null;
  notice: PhoneCloudNotice | null;
  /** The notice is only the relay's word: the list is deleted, and the phone keeps trying. */
  unproven: boolean;
  /** Which Mac pairing's account lists the host (a hash of its session token). */
  ownerPairing: string | null;
  syncedAt: number | null;
  offerDismissed: string | null;
};

export const emptyStored = (): Stored => ({
  state: emptyClientState(),
  deviceId: null,
  hostLabel: '',
  enrollPending: false,
  requestId: null,
  notice: null,
  unproven: false,
  ownerPairing: null,
  syncedAt: null,
  offerDismissed: null,
});

export const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** A Mac added this phone. Another host, or another key: nothing learned from the old one carries over. */
export function enrolledStored(cache: Stored, next: PhoneCloudCache): { cache: Stored; sameHost: boolean } {
  // No device id with the same pin: this phone lost its key and is added to the same host again.
  const sameHost = next.pinnedHostKey === cache.state.pinnedHostKey && (cache.deviceId === null || next.deviceId === cache.deviceId);
  const state = sameHost ? cache.state : { ...emptyClientState(), device: cache.state.device, counter: cache.state.counter };
  return {
    sameHost,
    cache: {
      ...cache,
      deviceId: next.deviceId,
      enrollPending: false,
      requestId: null,
      notice: null,
      unproven: false,
      ownerPairing: next.deviceId === cache.deviceId ? cache.ownerPairing : null,
      syncedAt: sameHost ? cache.syncedAt : null,
      state: { ...state, pinnedHostKey: next.pinnedHostKey, bootstrapKey: next.bootstrapKey },
    },
  };
}

/**
 * The saved list, gone: rows, cards, operations and the journal position (so
 * the next catch-up, if there is one, starts over). The key, the pin, the
 * revocation log and the audit copy stay. F12 and C10 delete their cached
 * transcripts here.
 */
export function withoutCache(state: CloudClientState): CloudClientState {
  return { ...state, rows: {}, cards: [], cursor: null, digestQueue: [], digestSeen: [], ops: [], opsDone: [] };
}

const AUDIT_ROWS = 200;

/**
 * The client's local record, bounded. While the host key is wrong every pass
 * notes it again, and Android cannot read back a stored value near 2 MB. A
 * repeat of the last row replaces it (keeping the latest time); past that, the
 * oldest rows go.
 */
export function compactAudit(rows: CloudClientState['localAudit']): CloudClientState['localAudit'] {
  const out: CloudClientState['localAudit'] = [];
  for (const row of rows) {
    const last = out.at(-1);
    if (last && last.event === row.event && JSON.stringify(last.data) === JSON.stringify(row.data)) out[out.length - 1] = row;
    else out.push(row);
  }
  return out.slice(-AUDIT_ROWS);
}

export function withoutOps(state: CloudClientState, opIds: string[]): void {
  state.ops = (state.ops ?? []).filter((o) => !opIds.includes(o.op.opId));
}

/**
 * A create an earlier build left for the outbox's replay, which would send it
 * with the Mac on: it is the drive's to send now (phone-cloud-new.ts).
 */
export function holdSavedCreates(state: CloudClientState, mirror: PhoneMirrorCache): void {
  for (const o of state.ops ?? []) {
    if (o.op.kind !== 'create') continue;
    o.byCaller = true;
    if (o.transmitted) void mirror.updateStarting((now) => now.map((e) => (e.createOpId === o.op.opId ? { ...e, asked: true as const } : e)));
  }
}
