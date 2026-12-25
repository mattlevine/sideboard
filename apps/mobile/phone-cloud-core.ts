import { readAssistants, revokeConnector, type CloudAssistantsView } from '../../packages/core/src/cloud/client/assistants';
import { CloudClient, type CloudClientEvent, type WebSocketLike } from '../../packages/core/src/cloud/client/cloud-client';
import { lockCloud, revokeSecret } from '../../packages/core/src/cloud/client/client-flows';
import { refreshRows } from '../../packages/core/src/cloud/client/client-journal';
import {
  emptyClientState,
  lockResultText,
  REVOKE_STATE_TEXT,
  type CloudClientState,
  type CloudClientStore,
} from '../../packages/core/src/cloud/client/client-state';
import { generateSigningKeyPair } from '../../packages/core/src/cloud/keys';
import { acceptCloudEnrolled } from '../../packages/core/src/remote/phone-cloud-reply';
import { goneFromEveryPairing, listCloudHosts, type PhoneCloudRow } from './phone-cloud-hosts';
import { offCloud, phoneCloudWorkspaces, type PhoneCloudNotice, type PhoneCloudWorkspace } from './phone-cloud-view';

/**
 * This phone as a client of the person's self-hosted cloud host
 * (docs/system/self-hosted-cloud.md §2.3, §2.7, §25.7). The core client does
 * the work; this keeps what it saves (the pin, the enrolled key, the rows) and
 * decides when the saved list is deleted. Storage, the keychain, random bytes
 * and sockets come in from phone-cloud.ts, so core's tests run all of this.
 *
 * Nothing here reaches the Mac: the phone uses a Mac pairing's relay session
 * token, which works with that Mac off.
 */

export type PhoneCloudDeps = {
  /** AsyncStorage: everything but the signing key. */
  storage: { getItem(key: string): Promise<string | null>; setItem(key: string, value: string): Promise<void> };
  /** The keychain: the signing key only. */
  secure: { getItem(key: string): Promise<string | null>; setItem(key: string, value: string): Promise<void> };
  randomBytes(length: number): Uint8Array;
  openSocket(url: string): WebSocketLike;
  now?: () => number;
};

export type { PhoneCloudRow };

export type PhoneCloudView = {
  deviceId: string | null;
  hostLabel: string;
  notice: PhoneCloudNotice | null;
  enrollPending: boolean;
  offerDismissed: string | null;
  /** A session is open with a host that is online. */
  connected: boolean;
  /** The last time this phone was in step with its host. */
  syncedAt: number | null;
  workspaces: PhoneCloudWorkspace[];
};

const KEY = 'sideboard.cloud-client';
const SECRET_KEY = 'sideboard.cloud-client.device-secret';
const PHONE_CONTROL_PREFIX = '\u0000sb.phone\n';

type Stored = {
  state: CloudClientState;
  deviceId: string | null;
  hostLabel: string;
  enrollPending: boolean;
  requestId: string | null;
  notice: PhoneCloudNotice | null;
  syncedAt: number | null;
  offerDismissed: string | null;
};

const emptyStored = (): Stored => ({ state: emptyClientState(), deviceId: null, hostLabel: '', enrollPending: false, requestId: null, notice: null, syncedAt: null, offerDismissed: null });

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * The saved list, gone: rows, cards, operations and the journal position (so
 * the next catch-up, if there is one, starts over). The key, the pin, the
 * revocation log and the audit copy stay. F12 and C10 delete their cached
 * transcripts here.
 */
function withoutCache(state: CloudClientState): CloudClientState {
  return { ...state, rows: {}, cards: [], cursor: null, digestQueue: [], digestSeen: [], ops: [], opsDone: [] };
}

export function createPhoneCloud(deps: PhoneCloudDeps) {
  const now = deps.now ?? Date.now;
  let cache = emptyStored();
  /** The secret half last written to the keychain. */
  let savedSecret: string | null = null;
  /**
   * Set when this phone could not read its stored cloud state or key (a
   * keychain or storage error, not a missing key). Shown to the person; while
   * set, the phone neither signs nor makes a new key, so a transient error
   * never replaces the key its cloud host knows.
   */
  let readError: string | null = null;
  /** Storage has been read, so writing cannot replace a pin and key this process never saw. */
  let loaded = false;
  let hydrating: Promise<void> | null = null;
  let writing: Promise<boolean> = Promise.resolve(true);
  let live: CloudClient | null = null;
  let liveCredentials = '';
  /** Bumped when the saved state is replaced: an older client's late saves and events are ignored. */
  let generation = 0;
  let locking = false;
  let shown = '';
  const changeListeners = new Set<() => void>();
  const enrolledListeners = new Set<() => void>();
  /** `cleared`: the saved list was deleted. `unpaired`: and no Mac is paired, so nothing may reconnect. */
  const clearedListeners = new Set<(why: 'cleared' | 'unpaired') => void>();

  function listen<T>(set: Set<T>, listener: T): () => void {
    set.add(listener);
    return () => void set.delete(listener);
  }

  function view(): PhoneCloudView {
    return {
      deviceId: cache.deviceId,
      hostLabel: cache.hostLabel,
      notice: cache.notice,
      enrollPending: cache.enrollPending,
      offerDismissed: cache.offerDismissed,
      connected: Boolean(live?.role && live.hostOnline),
      syncedAt: cache.syncedAt,
      workspaces: phoneCloudWorkspaces(cache.state.rows ?? {}),
    };
  }

  function notify(): void {
    // `syncedAt` moves on every catch-up and is read only once disconnected, so it alone redraws nothing.
    const next = JSON.stringify({ ...view(), syncedAt: null });
    if (next === shown) return;
    shown = next;
    for (const listener of changeListeners) listener();
  }

  /** The keychain first, then storage without the secret, one write at a time. True once both are saved. */
  function persist(): Promise<boolean> {
    writing = writing.then(async () => {
      if (!loaded) return false;
      try {
        const secret = cache.state.device?.secretKey ?? null;
        if (secret && secret !== savedSecret) {
          await deps.secure.setItem(SECRET_KEY, secret);
          savedSecret = secret;
        }
        const device = cache.state.device ? { publicKey: cache.state.device.publicKey } : cache.state.device;
        await deps.storage.setItem(KEY, JSON.stringify({ ...cache, state: { ...cache.state, device } }));
        return true;
      } catch {
        return false;
      }
    });
    return writing;
  }

  async function load(): Promise<boolean> {
    readError = null;
    let raw: string | null;
    try {
      raw = await deps.storage.getItem(KEY);
    } catch {
      readError = 'This phone could not read its cloud settings. Close and reopen the app to try again.';
      return false;
    }
    loaded = true;
    try {
      if (raw) cache = { ...emptyStored(), ...(JSON.parse(raw) as Partial<Stored>) };
    } catch {
      // Unparseable: start empty.
    }
    const device = cache.state.device;
    if (device?.secretKey) {
      // An install from before the keychain: move the key there, then drop it from storage.
      void persist();
      return true;
    }
    if (!device) return true;
    let secret: string | null;
    try {
      secret = await deps.secure.getItem(SECRET_KEY);
    } catch {
      // A read error is not a missing key: keep the device and say so.
      readError = 'This phone could not read its cloud key from the keychain. Unlock the phone, then close and reopen the app.';
      return false;
    }
    savedSecret = secret;
    // Only a key the keychain confirms is gone resets the device (the phone is added again).
    cache = { ...cache, state: { ...cache.state, device: secret ? { ...device, secretKey: secret } : null } };
    return true;
  }

  /** Read the saved state once; a failed read is tried again on the next call. */
  function hydrate(): Promise<void> {
    hydrating ??= load().then((ok) => {
      if (!ok) hydrating = null;
      notify();
    });
    return hydrating;
  }

  /** Close the session and ignore anything its client still has to say. */
  function dropClient(): void {
    const old = live;
    live = null;
    generation += 1;
    // After the current step: the event that got us here is still being handled by that client.
    if (old) queueMicrotask(() => old.close());
  }

  function clearSaved(notice: PhoneCloudNotice | null, why: 'cleared' | 'unpaired' = 'cleared'): void {
    dropClient();
    cache = { ...cache, notice, syncedAt: null, offerDismissed: null, state: withoutCache(cache.state) };
    void persist();
    notify();
    for (const listener of clearedListeners) listener(why);
  }

  function setNotice(notice: PhoneCloudNotice | null): void {
    if (cache.notice === notice) return;
    cache = { ...cache, notice };
    void persist();
    notify();
  }

  /**
   * What ends the saved list. Anything that says this phone is off the cloud
   * deletes it, the relay's word included: deleting is safe to be wrong about.
   * Nothing on anyone's word changes the pin or the key.
   */
  function onClientEvent(event: CloudClientEvent): void {
    if (event.kind === 'host-key-mismatch') return setNotice('key-changed');
    // Only the pinned host can open a session with this key, so a changed-key notice is over.
    if (event.kind === 'session-open') return cache.notice === 'key-changed' ? setNotice(null) : notify();
    if (!locking) {
      const reason = event.kind === 'refused' || event.kind === 'session-closed' ? event.reason : '';
      if ((event.kind === 'refused' && reason === 'not enrolled') || reason === 'removed') return clearSaved('removed');
      if (reason === 'locked') return clearSaved('locked');
      if (event.kind === 'forgotten') return clearSaved('gone');
    }
    notify();
  }

  function clientFor(relayUrl: string, sessionTokens: string[]): CloudClient {
    if (readError) throw new Error(readError);
    if (!cache.deviceId) throw new Error('This phone is not on your cloud host yet.');
    const credentials = `${relayUrl}\n${[...sessionTokens].sort().join(',')}`;
    if (live && credentials !== liveCredentials) dropClient();
    if (live) return live;
    liveCredentials = credentials;
    const made = generation;
    let client: CloudClient | null = null;
    const store: CloudClientStore = {
      // Fields added in later releases (the journal cursor, the outbox) start empty.
      load: () => ({ ...emptyClientState(), ...copy(cache.state) }),
      save: (state) => {
        if (made !== generation) return;
        cache = { ...cache, state: copy(state), ...(client?.role ? { syncedAt: now() } : {}) };
        void persist();
        notify();
      },
    };
    client = new CloudClient({
      relayUrl,
      deviceId: cache.deviceId,
      credentials: { sessionTokens },
      store,
      openSocket: deps.openSocket,
      mode: 'enrolled',
      now,
      onEvent: (event) => {
        if (made === generation) onClientEvent(event);
      },
      // While open, a restarted cloud host is attested from here with no tap.
      autoResume: true,
    });
    live = client;
    return client;
  }

  /**
   * Open (or reuse) this phone's session, resumed: attested, audit continued,
   * and the journal caught up, so the rows and the open cards are saved here.
   * Null when this phone is not on a cloud host, or cannot read its key.
   */
  async function openSession(relayUrl: string, sessionTokens: string[]): Promise<CloudClient | null> {
    await hydrate();
    if (readError || !cache.deviceId || !cache.state.device || sessionTokens.length === 0 || offCloud(cache.notice)) return null;
    const client = clientFor(relayUrl, sessionTokens);
    await client.resume();
    await refreshRows(client);
    notify();
    return client;
  }

  /**
   * One pass while a screen shows the cloud: list the hosts, delete the saved
   * list if ours is gone, else connect or catch up. Gives the relay's rows,
   * null when it did not answer (the saved list is what there is).
   */
  async function refresh(relayUrl: string, sessionTokens: string[]): Promise<PhoneCloudRow[] | null> {
    await hydrate();
    if (sessionTokens.length === 0) return null;
    const hosts = await listCloudHosts(deps.openSocket, relayUrl, sessionTokens);
    const deviceId = cache.deviceId;
    if (!hosts || !deviceId) {
      notify();
      return hosts;
    }
    const mine = hosts.find((h) => h.deviceId === deviceId);
    if (!mine && (await goneFromEveryPairing(deps.openSocket, relayUrl, sessionTokens, deviceId))) {
      if (!offCloud(cache.notice) && cache.deviceId === deviceId) clearSaved('gone');
      return hosts;
    }
    if (mine) {
      if (mine.deviceLabel && mine.deviceLabel !== cache.hostLabel) {
        cache = { ...cache, hostLabel: mine.deviceLabel };
        void persist();
      }
      // Listed again: the relay's earlier word was wrong, or a hiccup.
      if (cache.notice === 'gone') setNotice(null);
      // Nothing to connect to: show the saved list now rather than wait out a handshake.
      if (!mine.online) {
        notify();
        return hosts;
      }
    }
    try {
      // Connected already: only the journal moves. The same guards as the client's own resume.
      if (live?.role && !live.hold && !live.restricted && live.features?.journal) {
        await live.catchUp();
        await refreshRows(live);
      } else await openSession(relayUrl, sessionTokens);
    } catch {
      // Unreachable or refused: the notice (if any) is set, and the next pass tries again.
    }
    notify();
    return hosts;
  }

  return {
    hydrate,
    view,
    refresh,
    openSession,
    readError: () => readError,
    /** The cloud host this phone is on, or null. */
    enrolledFor: () => (offCloud(cache.notice) ? null : cache.deviceId),

    /** The person tapped "Add this phone": ask the next Mac this phone opens. */
    requestEnroll(): void {
      // A removed key never counts again (the revocation log only grows), so joining again starts over.
      if (offCloud(cache.notice)) {
        dropClient();
        cache = { ...emptyStored(), hostLabel: cache.hostLabel };
      }
      const requestId = Array.from(deps.randomBytes(16), (b) => b.toString(16).padStart(2, '0')).join('');
      cache = { ...cache, enrollPending: true, requestId };
      void persist();
      notify();
    },

    dismissOffer(deviceId: string): void {
      cache = { ...cache, offerDismissed: deviceId };
      void persist();
      notify();
    },

    /**
     * The control message for the Mac, or null when nothing is pending. A new
     * key goes to the Mac only once the phone has saved it (keychain and
     * state), so the Mac never enrolls a key this phone could lose.
     */
    async pendingEnrollCommand(label = 'Phone'): Promise<{ type: 'prompt'; text: string } | null> {
      await hydrate();
      if (!cache.enrollPending || readError) return null;
      if (!cache.state.device) cache = { ...cache, state: { ...cache.state, device: generateSigningKeyPair() } };
      if (!(await persist())) return null;
      const payload = { op: 'cloud-enroll', publicKey: cache.state.device!.publicKey, label, requestId: cache.requestId };
      return { type: 'prompt', text: PHONE_CONTROL_PREFIX + JSON.stringify(payload) };
    },

    /**
     * The owner Mac answered. The pin is taken only from a sealed reply to this
     * phone's own pending request (core remote/phone-cloud-reply.ts). True when
     * the message was a cloud one, taken or not.
     */
    applyReply(control: Record<string, unknown>, sealed: boolean): boolean {
      if (control.op !== 'cloud-enrolled') return false;
      const next = acceptCloudEnrolled(
        { enrollPending: cache.enrollPending, requestId: cache.requestId, deviceId: cache.deviceId, pinnedHostKey: cache.state.pinnedHostKey, bootstrapKey: cache.state.bootstrapKey },
        control,
        sealed,
      );
      if (!next) return true;
      const sameHost = next.deviceId === cache.deviceId && next.pinnedHostKey === cache.state.pinnedHostKey;
      dropClient();
      // Another host, or another key: nothing learned from the old one carries over.
      const state = sameHost ? cache.state : { ...emptyClientState(), device: cache.state.device, counter: cache.state.counter };
      cache = {
        ...cache,
        deviceId: next.deviceId,
        enrollPending: false,
        requestId: null,
        notice: null,
        syncedAt: sameHost ? cache.syncedAt : null,
        state: { ...state, pinnedHostKey: next.pinnedHostKey, bootstrapKey: next.bootstrapKey },
      };
      void persist();
      notify();
      for (const listener of enrolledListeners) listener();
      return true;
    },

    /** Every Mac pairing was forgotten: the saved list goes, and nothing reconnects. */
    async forgetPairings(): Promise<void> {
      await hydrate();
      clearSaved(cache.notice, 'unpaired');
    },

    close(): void {
      live?.close();
      live = null;
      notify();
    },

    /** The secrets on the host, by name. */
    async secrets(relayUrl: string, sessionTokens: string[]): Promise<{ id: string; name: string; version: number }[]> {
      await hydrate();
      const client = await openSession(relayUrl, sessionTokens);
      if (!client) return [];
      const status = await client.request({ type: 'status' }, ['status']);
      return Array.isArray(status.secrets) ? (status.secrets as { id: string; name: string; version: number }[]) : [];
    },

    /** Revoke from the phone: one of the three states, never merged. */
    async revoke(relayUrl: string, sessionTokens: string[], id: string, version: number): Promise<string> {
      await hydrate();
      const result = await revokeSecret(clientFor(relayUrl, sessionTokens), id, version);
      return REVOKE_STATE_TEXT[result.state];
    },

    /**
     * Lock my cloud from the phone. Timed from the tap; the relay half never
     * waits on a handshake. The saved list is deleted whatever the answer.
     */
    async lock(relayUrl: string, sessionTokens: string[]): Promise<string[]> {
      const startedAt = now();
      await hydrate();
      const client = clientFor(relayUrl, sessionTokens);
      locking = true;
      let confirmed = false;
      try {
        if (!client.isOpen()) await client.connect().catch(() => undefined);
        const result = await lockCloud(client, { startedAt });
        confirmed = result.relayDisconnect || result.hostConfirmed;
        return lockResultText(result);
      } finally {
        locking = false;
        // Says "locked" only when someone confirmed it; an unconfirmed Lock is retried from the saved log.
        clearSaved(confirmed ? 'locked' : cache.notice);
      }
    },

    /** S3b: the assistants connected to the cloud host (Settings → Cloud → Assistants), names and hosts only. */
    async assistants(relayUrl: string, sessionTokens: string[]): Promise<CloudAssistantsView | null> {
      await hydrate();
      const client = clientFor(relayUrl, sessionTokens);
      if (!client.role) await client.resume();
      return readAssistants(client).catch(() => null);
    },

    /** S3b: revoke an assistant from the phone (a `revoke-connector` entry): one of the three states, never merged. */
    async revokeAssistant(relayUrl: string, sessionTokens: string[], grantId: string): Promise<string> {
      await hydrate();
      const result = await revokeConnector(clientFor(relayUrl, sessionTokens), grantId);
      return REVOKE_STATE_TEXT[result.state];
    },

    onChange: (listener: () => void) => listen(changeListeners, listener),
    /** Called when this phone has just been added to a cloud host (the asks feed connects again). */
    onEnrolled: (listener: () => void) => listen(enrolledListeners, listener),
    onCleared: (listener: (why: 'cleared' | 'unpaired') => void) => listen(clearedListeners, listener),
  };
}

export type PhoneCloud = ReturnType<typeof createPhoneCloud>;
