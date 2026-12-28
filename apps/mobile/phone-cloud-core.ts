import { CloudClient, type CloudClientEvent, type WebSocketLike } from '../../packages/core/src/cloud/client/cloud-client';
import { lockCloud } from '../../packages/core/src/cloud/client/client-flows';
import { refreshRows } from '../../packages/core/src/cloud/client/client-journal';
import type { ResumeStep } from '../../packages/core/src/cloud/client/client-resume';
import {
  emptyClientState,
  lockResultText,
  type CloudClientStore,
} from '../../packages/core/src/cloud/client/client-state';
import { generateSigningKeyPair } from '../../packages/core/src/cloud/keys';
import { acceptCloudEnrolled } from '../../packages/core/src/remote/phone-cloud-reply';
import { phoneChatActions, phoneCloudActions, phoneMirrorActions, afterRefresh } from './phone-cloud-actions';
import { askCloudHosts, findOwnerPairing, hasPairing, ownerFirst, type PhoneCloudRow } from './phone-cloud-hosts';
import { phoneMirrorCache, type PhoneMirrorStorage, type PhoneMirrorView } from './phone-cloud-mirror';
import { compactAudit, copy, emptyStored, withoutCache, type Stored } from './phone-cloud-stored';
import { HOST_NOT_LISTED, HOST_OFFLINE, KEY_CHANGED, phoneConnectWhy, phoneQueuedWhy, phoneSessionWhy, RELAY_REFUSED, RELAY_SILENT } from './phone-cloud-why';
import { offCloud, offForGood, phoneCloudPlaces, phoneCloudWorkspaces, type PhoneCloudNotice, type PhoneCloudPlace, type PhoneCloudWorkspace } from './phone-cloud-view';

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
  storage: PhoneMirrorStorage;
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
  /** The notice is only the relay's word, and this phone is still checking. */
  unproven: boolean;
  enrollPending: boolean;
  offerDismissed: string | null;
  /** A session is open with a host that is online. */
  connected: boolean;
  /** The last time this phone was in step with its host. */
  syncedAt: number | null;
  workspaces: PhoneCloudWorkspace[];
  /** Each cloud workspace's repo and open chats, for the one list (C9). */
  places: Record<string, PhoneCloudPlace>;
  /** The Mac's workspaces and chats, from the host's copy (F12). */
  mirror: PhoneMirrorView;
  /** Sends saved and not yet confirmed (C10): an open chat reads them again when this changes. */
  pending: number;
  /** Why the last try to reach the cloud host failed; absent once one worked. */
  blocked?: string;
};

const KEY = 'sideboard.cloud-client';
const SECRET_KEY = 'sideboard.cloud-client.device-secret';
const PHONE_CONTROL_PREFIX = '\u0000sb.phone\n';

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
  /** Why the last try to reach the host failed. In memory: a new process finds out on its first pass. */
  let blocked: string | null = null;
  const changeListeners = new Set<() => void>();
  const enrolledListeners = new Set<() => void>();
  /** `cleared`: the saved list was deleted. `unpaired`: and no Mac is paired, so nothing may reconnect. */
  const clearedListeners = new Set<(why: 'cleared' | 'unpaired') => void>();
  const mirror = phoneMirrorCache(deps.storage, () => notify());

  function listen<T>(set: Set<T>, listener: T): () => void {
    set.add(listener);
    return () => void set.delete(listener);
  }

  /** A new chat still starting says why its create or message has not gone. */
  function mirrorView(): PhoneMirrorView {
    const seen = mirror.view();
    if (!seen.starting) return seen;
    const ops = cache.state.ops ?? [];
    return { ...seen, starting: seen.starting.map((c) => ({ ...c, waiting: phoneQueuedWhy(ops, c.createOpId, c.sendOpId) ?? c.waiting })) };
  }

  function setBlocked(why: string | null): void {
    if (blocked === why) return;
    blocked = why;
    notify();
  }

  function view(): PhoneCloudView {
    const why = readError ?? (cache.notice === 'key-changed' ? KEY_CHANGED : blocked);
    return {
      deviceId: cache.deviceId,
      hostLabel: cache.hostLabel,
      notice: cache.notice,
      unproven: cache.unproven,
      enrollPending: cache.enrollPending,
      offerDismissed: cache.offerDismissed,
      connected: Boolean(live?.role && live.hostOnline),
      syncedAt: cache.syncedAt,
      workspaces: phoneCloudWorkspaces(cache.state.rows ?? {}),
      places: phoneCloudPlaces(cache.state.rows ?? {}),
      mirror: mirrorView(),
      pending: cache.state.ops?.length ?? 0,
      ...(why ? { blocked: why } : {}),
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
    // `loaded` lets `persist` write: not before the saved state is in `cache`, which follows with no more waiting.
    await mirror.load();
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
    if (secret) cache = { ...cache, state: { ...cache.state, device: { ...device, secretKey: secret } } };
    // Only a key the keychain confirms is gone (an Android restore brings the list back without it):
    // this phone is no longer added, so it is offered again.
    else void mirror.clear(), (cache = { ...cache, deviceId: null, ownerPairing: null, offerDismissed: null, syncedAt: null, state: withoutCache({ ...cache.state, device: null }) });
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

  /** Delete the saved list. `unproven`: only the relay said why, so the phone keeps its key and pin and keeps trying. */
  function clearSaved(notice: PhoneCloudNotice | null, { unproven = false, why = 'cleared' as 'cleared' | 'unpaired' } = {}): void {
    dropClient();
    blocked = null;
    void mirror.clear();
    cache = { ...cache, notice, unproven, syncedAt: null, offerDismissed: null, state: withoutCache(cache.state) };
    // The host itself said so: an "Add" tapped meanwhile would send the key it refuses.
    if (!unproven && offCloud(notice)) cache = { ...cache, enrollPending: false, requestId: null };
    void persist();
    notify();
    for (const listener of clearedListeners) listener(why);
  }

  function setNotice(notice: PhoneCloudNotice | null): void {
    if (cache.notice === notice && !cache.unproven) return;
    cache = { ...cache, notice, unproven: false };
    void persist();
    notify();
  }

  /**
   * The relay's word that this phone is off the cloud. Deleting the list is
   * safe to be wrong about; giving up is not, so nothing else changes.
   */
  function relaySays(notice: PhoneCloudNotice): void {
    // The host already said it.
    if (offForGood(cache)) return notify();
    if (!cache.unproven) return clearSaved(notice, { unproven: true });
    // The list is already gone. Telling the listeners again would reconnect them, to be told again.
    if (cache.notice !== notice) {
      cache = { ...cache, notice };
      void persist();
    }
    notify();
  }

  /**
   * What ends the saved list. Only the host's own word is final: a sealed
   * `refused`, or its signed lock statement. The relay's word (a closed
   * channel, a forgotten host) is unproven. Nothing on anyone's word changes
   * the pin or the key.
   */
  function onClientEvent(event: CloudClientEvent): void {
    if (event.kind === 'host-key-mismatch') return setNotice('key-changed');
    // Only the pinned host can open a session with this key: a changed key, or the relay calling the phone off, is over.
    if (event.kind === 'session-open') return cache.notice === 'key-changed' || cache.unproven ? setNotice(null) : notify();
    if (!locking) {
      if (event.kind === 'refused' && (event.reason === 'not enrolled' || event.reason === 'removed')) return clearSaved('removed');
      if (event.kind === 'lock-confirmed' || (event.kind === 'refused' && event.reason === 'locked')) return clearSaved('locked');
      if (event.kind === 'session-closed' && (event.reason === 'removed' || event.reason === 'locked')) return relaySays(event.reason);
      if (event.kind === 'forgotten') return relaySays('gone');
    }
    notify();
  }

  function clientFor(relayUrl: string, sessionTokens: string[]): CloudClient {
    if (readError) throw new Error(readError);
    if (!cache.deviceId) throw new Error('This phone is not on your cloud host yet.');
    const tokens = ownerFirst(cache.ownerPairing, sessionTokens);
    // The first token is the one the relay attaches with: learning the owner makes a new client.
    const credentials = `${relayUrl}\n${tokens[0] ?? ''}\n${[...tokens].sort().join(',')}`;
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
        // Trimmed on the client's own state too, so it does not grow in memory.
        state.localAudit = compactAudit(state.localAudit);
        cache = { ...cache, state: copy(state), ...(client?.role ? { syncedAt: now() } : {}) };
        void persist();
        notify();
      },
    };
    client = new CloudClient({
      relayUrl,
      deviceId: cache.deviceId,
      credentials: { sessionTokens: tokens },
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
    if (readError || !cache.deviceId || !cache.state.device || sessionTokens.length === 0 || offForGood(cache)) return null;
    const client = clientFor(relayUrl, sessionTokens);
    try {
      await client.resume();
      await refreshRows(client);
      await mirror.sync(client);
    } catch (err) {
      // One closed under it (the app left the screen) says nothing about the host.
      if (client === live) setBlocked(phoneConnectWhy(err, client.resumeStep));
      throw err;
    }
    if (client === live) setBlocked(phoneSessionWhy(client));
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
    const answer = await askCloudHosts(deps.openSocket, relayUrl, ownerFirst(cache.ownerPairing, sessionTokens));
    const hosts = answer === 'refused' ? null : answer;
    const deviceId = cache.deviceId;
    if (!hosts || !deviceId) {
      // An open session is not undone by one listing that failed.
      if (deviceId && !(live?.role && live.hostOnline)) setBlocked(answer === 'refused' ? RELAY_REFUSED : RELAY_SILENT);
      notify();
      return hosts;
    }
    const mine = hosts.find((h) => h.deviceId === deviceId);
    // Note which pairing owns the host while it is listed: later, only that one can say it is gone.
    if (!mine || !hasPairing(cache.ownerPairing, sessionTokens)) {
      const found = await findOwnerPairing(deps.openSocket, relayUrl, sessionTokens, deviceId, cache.ownerPairing);
      if (cache.deviceId !== deviceId) return hosts;
      if (found.owner !== cache.ownerPairing) {
        cache = { ...cache, ownerPairing: found.owner };
        void persist();
      }
      if (found.gone && !mine) {
        if (!offCloud(cache.notice)) relaySays('gone');
        return hosts;
      }
    }
    if (mine) {
      if (mine.deviceLabel && mine.deviceLabel !== cache.hostLabel) {
        cache = { ...cache, hostLabel: mine.deviceLabel };
        void persist();
      }
      // Nothing to connect to: show the saved list now rather than wait out a handshake.
      if (!mine.online) {
        setBlocked(HOST_OFFLINE);
        notify();
        return hosts;
      }
    }
    let step: ResumeStep | null = null;
    try {
      // Connected already: only the journal moves. The same guards as the client's own resume.
      if (live?.role && !live.hold && !live.restricted && live.features?.journal) {
        step = 'journal';
        await live.catchUp();
        await refreshRows(live);
        await mirror.sync(live);
        setBlocked(null);
        step = 'outbox';
        await afterRefresh(live, mirror);
      } else await openSession(relayUrl, sessionTokens);
    } catch (err) {
      // Unreachable or refused: the notice (if any) is set, and the next pass tries again. `openSession` says why itself.
      if (!mine) setBlocked(HOST_NOT_LISTED);
      else if (step) setBlocked(phoneConnectWhy(err, step));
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
    enrolledFor: () => (offForGood(cache) ? null : cache.deviceId),

    /** The person tapped "Add this phone": ask the next Mac this phone opens. */
    requestEnroll(): void {
      // A removed key never counts again (the revocation log only grows), so joining again starts over.
      // Not on the relay's word alone: the key, the pin and the log stay until the host says so.
      if (offForGood(cache)) {
        dropClient();
        cache = { ...emptyStored(), hostLabel: cache.hostLabel };
      }
      const requestId = Array.from(deps.randomBytes(16), (b) => b.toString(16).padStart(2, '0')).join('');
      cache = { ...cache, enrollPending: true, requestId };
      void persist();
      notify();
    },

    /** Stop waiting for a Mac to answer. A reply that arrives later is not taken. */
    cancelEnroll(): void {
      cache = { ...cache, enrollPending: false, requestId: null };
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
      // No device id with the same pin: this phone lost its key and is added to the same host again.
      const sameHost = next.pinnedHostKey === cache.state.pinnedHostKey && (cache.deviceId === null || next.deviceId === cache.deviceId);
      dropClient();
      // Another host, or another key: nothing learned from the old one carries over.
      const state = sameHost ? cache.state : { ...emptyClientState(), device: cache.state.device, counter: cache.state.counter };
      if (!sameHost) void mirror.clear();
      cache = {
        ...cache,
        deviceId: next.deviceId,
        enrollPending: false,
        requestId: null,
        notice: null,
        unproven: false,
        ownerPairing: next.deviceId === cache.deviceId ? cache.ownerPairing : null,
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
      clearSaved(cache.notice, { unproven: cache.unproven, why: 'unpaired' });
    },

    close(): void {
      live?.close();
      live = null;
      notify();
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
      let byHost = false;
      try {
        if (!client.isOpen()) await client.connect().catch(() => undefined);
        const result = await lockCloud(client, { startedAt });
        confirmed = result.relayDisconnect || result.hostConfirmed;
        byHost = result.hostConfirmed;
        return lockResultText(result);
      } finally {
        locking = false;
        // Says "locked" only when someone confirmed it. Without the host's own word the phone keeps trying,
        // which also delivers the Lock from the saved log.
        clearSaved(confirmed ? 'locked' : cache.notice, { unproven: confirmed ? !byHost : cache.unproven });
      }
    },

    ...phoneCloudActions({ hydrate, openSession, clientFor }),
    ...phoneMirrorActions({ hydrate, openSession, live: () => (live?.role && live.hostOnline ? live : null), mirror }),
    ...phoneChatActions({ hydrate, openSession, clientFor, live: () => (live?.role && live.hostOnline ? live : null), mirror, saved: () => cache.state }),
    sawLive: mirror.saw,

    onChange: (listener: () => void) => listen(changeListeners, listener),
    /** Called when this phone has just been added to a cloud host (the asks feed connects again). */
    onEnrolled: (listener: () => void) => listen(enrolledListeners, listener),
    onCleared: (listener: (why: 'cleared' | 'unpaired') => void) => listen(clearedListeners, listener),
  };
}

export type PhoneCloud = ReturnType<typeof createPhoneCloud>;
