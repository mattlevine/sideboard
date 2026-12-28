import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createPhoneCloud, type PhoneCloud } from '../../../../apps/mobile/phone-cloud-core.ts';
import { findOwnerPairing, hasPairing } from '../../../../apps/mobile/phone-cloud-hosts.ts';
import { compactAudit } from '../../../../apps/mobile/phone-cloud-stored.ts';
import { PHONE_CLOUD_NOTICE_TEXT, phoneCloudNoticeText, phoneCloudOffer, phoneCloudSectionRows, phoneCloudStatusText, phoneCloudWorkspaces } from '../../../../apps/mobile/phone-cloud-view.ts';
import { dispatchPhoneCloud, setPhoneCloudEnroller } from '../remote/phone-cloud.js';
import { generateHostSecretKey, generatePhoneToken, HostChannel, hostPublicKey, PhoneChannel } from '../remote/phone-e2ee.js';
import { addClient, lockCloud, removeClient } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { HostWorkspaces } from './host/host-workspaces.js';
import { openWs, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { MitmRelay, type MitmRule } from './testing/mitm-relay.js';
import { startWorkspaces } from './testing/workspace-stack.js';

/**
 * C8, "Ready to work alone" (docs/system/self-hosted-cloud.md §25.7): the
 * phone's own cloud module (apps/mobile/phone-cloud-core.ts) against a real
 * relay and cloud host, with memory standing in for AsyncStorage and the
 * keychain. The Mac signs the phone once over the sealed channel, then stops.
 * What needs a device: the two stores themselves, the React Native rows, and
 * the phone's network coming and going.
 */

const PREFIX = '\u0000sb.phone\n';
const STORE_KEY = 'sideboard.cloud-client';

/** One phone: what it keeps on disk, and a new app process on top of it. */
function handset() {
  const storage = new Map<string, string>();
  const keychain = new Map<string, string>();
  const apps: PhoneCloud[] = [];
  return {
    storage,
    keychain,
    apps,
    app(): PhoneCloud {
      const made = createPhoneCloud({
        storage: { getItem: async (k) => storage.get(k) ?? null, setItem: async (k, v) => void storage.set(k, v), removeItem: async (k) => void storage.delete(k) },
        secure: { getItem: async (k) => keychain.get(k) ?? null, setItem: async (k, v) => void keychain.set(k, v) },
        randomBytes: (n) => new Uint8Array(randomBytes(n)),
        openSocket: openWs,
      });
      apps.push(made);
      return made;
    },
    saved() {
      return JSON.parse(storage.get(STORE_KEY) ?? '{}') as {
        deviceId?: string | null;
        state?: { device?: { publicKey: string; secretKey?: string } | null; pinnedHostKey?: string | null; rows?: Record<string, unknown>; cards?: unknown[]; cursor?: unknown };
      };
    },
  };
}

const settled = () => new Promise((r) => setTimeout(r, 30));

describe('C8: the phone works with the Mac off', { timeout: 60_000 }, () => {
  let stack: CloudStack | undefined;
  let mitm: MitmRelay | null = null;
  const closers: (() => Promise<void>)[] = [];
  const phones: ReturnType<typeof handset>[] = [];
  afterEach(async () => {
    setPhoneCloudEnroller(null);
    for (const phone of phones.splice(0)) for (const app of phone.apps) app.close();
    await mitm?.close();
    mitm = null;
    for (const c of closers.splice(0)) await c().catch(() => {});
    await stack?.close();
    stack = undefined;
  });

  /** The sealed phone ↔ Mac channel, with the owner Mac signing whatever the phone asks. */
  function macChannel(mac: CloudClient) {
    setPhoneCloudEnroller(async (publicKey, label) => {
      await addClient(mac, publicKey, label);
      return { deviceId: stack!.deviceId, hostKey: mac.hostKey!, bootstrapKey: mac.state.bootstrapKey!, label };
    });
    const secret = generateHostSecretKey();
    const token = generatePhoneToken();
    const phoneSide = new PhoneChannel(() => ({ hostPublicKey: hostPublicKey(secret), phoneToken: token }));
    const macSide = new HostChannel(secret, (got) => got === token);
    const hello = phoneSide.onRelayMessage(JSON.stringify({ type: 'paired', deviceId: 'mac-owner' })).send[0] as { clientPublicKey: string; clientNonce: string };
    const ready = macSide.readyFor({ v: 1, clientPublicKey: hello.clientPublicKey, clientNonce: hello.clientNonce })!;
    const auth = phoneSide.onRelayMessage(JSON.stringify({ type: 'e2ee_ready', ...ready })).send[0] as { frame: string };
    phoneSide.onRelayMessage(JSON.stringify({ type: 'e2ee', frame: macSide.openFrame(auth.frame)!.okFrame! }));

    /** What the phone's App does with a message: decode the control, say whether it was sealed. */
    const deliver = (app: PhoneCloud, raw: string) => {
      const step = phoneSide.onRelayMessage(raw);
      if (!step.forward) return false;
      const text = (JSON.parse(step.forward) as { text: string }).text;
      return app.applyReply(JSON.parse(text.slice(PREFIX.length)) as Record<string, unknown>, step.sealed === true);
    };
    return {
      deliver,
      /** The Mac takes the phone's command and answers it, sealed. */
      async answer(app: PhoneCloud, command: { text: string }) {
        const reply = await new Promise<object>((resolve) => dispatchPhoneCloud(command.text, resolve));
        deliver(app, JSON.stringify({ type: 'e2ee', frame: macSide.sealApp({ type: 'assistant', text: PREFIX + JSON.stringify(reply) })! }));
      },
    };
  }

  async function setup(workspaces = 2) {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const ws = await startWorkspaces(stack);
    closers.push(() => ws.close());
    const ids: string[] = [];
    for (let i = 0; i < workspaces; i++) {
      const machine = await ws.machine({ project: `/p${i}` });
      machine.start();
      await until(() => machine.host.connected, 5000, 'workspace connected');
      ids.push(machine.workspaceId);
    }
    const phone = handset();
    phones.push(phone);
    return { stack, mac, phone, ids: ids.sort(), tokens: [stack.phoneSession] };
  }

  async function enrol(app: PhoneCloud, mac: CloudClient) {
    await app.hydrate();
    app.requestEnroll();
    const channel = macChannel(mac);
    await channel.answer(app, (await app.pendingEnrollCommand())!);
    await settled();
  }

  /** Enrolled, listed once with the Mac on, then the Mac stopped. */
  async function enrolledThenMacOff(workspaces = 2) {
    const env = await setup(workspaces);
    const app = env.phone.app();
    await enrol(app, env.mac);
    await app.refresh(env.stack.relayUrl, env.tokens);
    expect(app.view().workspaces).toHaveLength(workspaces);
    env.mac.close();
    setPhoneCloudEnroller(null);
    app.close();
    return env;
  }

  const listed = (app: PhoneCloud) => app.view().workspaces.map((w) => w.id).sort();

  it('enrolled once, reconnects and lists with the Mac off, even after the cloud host restarted', async () => {
    const { stack, mac, phone, ids, tokens } = await setup();
    const first = phone.app();
    await enrol(first, mac);
    expect(first.enrolledFor()).toBe(stack.deviceId);
    // The signing key is in the keychain only.
    expect(phone.saved().state?.device?.secretKey).toBeUndefined();
    expect(phone.keychain.size).toBe(1);

    // The Mac stops before the phone has listed anything.
    mac.close();
    setPhoneCloudEnroller(null);
    first.close();
    // A restarted host waits for one of the person's devices: the phone is enough.
    await stack.startHost();
    // What `serve-cloud` sets up on every start: the workspaces service that knows the rows.
    const workspaces = new HostWorkspaces(stack.host);
    closers.unshift(async () => workspaces.close());
    await until(() => stack.host.relayMerged, 5000, 'host back');
    expect(stack.host.hold).toBe(true);

    const app = phone.app();
    const hosts = await app.refresh(stack.relayUrl, tokens);
    expect(hosts).toEqual([expect.objectContaining({ deviceId: stack.deviceId, ownerBound: true, online: true })]);
    await until(() => listed(app).length === ids.length, 10_000, 'rows');
    expect(listed(app)).toEqual(ids);
    expect(app.view()).toMatchObject({ connected: true, notice: null });
    expect(app.view().syncedAt).not.toBeNull();
    expect(app.view().workspaces[0]).toMatchObject({ title: 'Test workspace' });
    expect(stack.host.hold).toBe(false);
  });

  it('keeps the saved list, marked, when neither the relay nor the host answers', async () => {
    const { stack, phone, ids, tokens } = await enrolledThenMacOff();
    const offline = phone.app();
    expect(await offline.refresh('ws://127.0.0.1:9/remote', tokens)).toBeNull();
    expect(listed(offline)).toEqual(ids);
    expect(offline.view().connected).toBe(false);
    expect(phoneCloudStatusText(offline.view())).toMatch(/^Not connected\. Saved list from /);

    stack.stopHost();
    await settled();
    const hostDown = phone.app();
    const started = Date.now();
    const hosts = await hostDown.refresh(stack.relayUrl, tokens);
    expect(hosts).toEqual([expect.objectContaining({ online: false })]);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(listed(hostDown)).toEqual(ids);

    // Credentials the relay refuses are not "your cloud is gone".
    const refused = phone.app();
    expect(await refused.refresh(stack.relayUrl, ['not-a-session'])).toBeNull();
    expect(listed(refused)).toEqual(ids);
    expect(refused.view().notice).toBeNull();
  });

  it('pins nothing from a reply that is not sealed', async () => {
    const { stack, mac, phone, tokens } = await setup(0);
    const app = phone.app();
    await app.hydrate();
    app.requestEnroll();
    const command = (await app.pendingEnrollCommand())!;
    const { requestId } = JSON.parse(command.text.slice(PREFIX.length)) as { requestId: string };
    // The relay writes the answer in plaintext, even with the right request id and its own keys.
    const forged = { op: 'cloud-enrolled', requestId, deviceId: stack.deviceId, hostKey: 'K'.repeat(43), bootstrapKey: 'B'.repeat(43) };
    const channel = macChannel(mac);
    channel.deliver(app, JSON.stringify({ type: 'assistant', text: PREFIX + JSON.stringify(forged) }));
    app.applyReply(forged, false);
    await settled();
    expect(app.enrolledFor()).toBeNull();
    expect(app.view()).toMatchObject({ deviceId: null, enrollPending: true });
    expect(phone.saved().state?.pinnedHostKey).toBeNull();
    expect(await app.openSession(stack.relayUrl, tokens)).toBeNull();

    // The sealed answer to the same request is still taken.
    await channel.answer(app, command);
    await settled();
    expect(app.enrolledFor()).toBe(stack.deviceId);
    expect(phone.saved().state?.pinnedHostKey).toBe(stack.execKey());
  });

  it('refuses a changed host key, says so, and keeps the pin and the saved list', async () => {
    const { stack, phone, ids, tokens } = await enrolledThenMacOff();
    const pinned = phone.saved().state?.pinnedHostKey;
    mitm = new MitmRelay(stack.relayUrl);
    const through = await mitm.start();
    mitm.impersonateHost();

    const app = phone.app();
    await app.refresh(through, tokens);
    await settled();
    expect(app.view()).toMatchObject({ notice: 'key-changed', connected: false });
    expect(PHONE_CLOUD_NOTICE_TEXT['key-changed']).toMatch(/key changed, so this phone did not connect/);
    expect(phoneCloudOffer([{ deviceId: stack.deviceId, ownerBound: true }], app.view())).toEqual({
      text: PHONE_CLOUD_NOTICE_TEXT['key-changed'],
      action: 'Add this phone again',
      dismissable: false,
    });
    // The phone never authenticated to the other key, and took nothing from it.
    expect(mitm.conns.every((c) => c.fakeAuth === null)).toBe(true);
    expect(phone.saved().state?.pinnedHostKey).toBe(pinned);
    expect(listed(app)).toEqual(ids);

    // Still said after the app restarts.
    app.close();
    const again = phone.app();
    await again.hydrate();
    expect(again.view().notice).toBe('key-changed');
    // The pinned host again (the impersonation ends): connected, and the notice goes.
    mitm.impersonation = null;
    await again.refresh(through, tokens);
    await until(() => again.view().connected, 5000, 'connected');
    expect(again.view().notice).toBeNull();
  });

  it('takes a new key only from the Mac, and starts over with it', async () => {
    const { phone } = await enrolledThenMacOff(1);
    const app = phone.app();
    await app.hydrate();
    const deviceId = app.view().deviceId!;
    const before = phone.saved().state!.device!.publicKey;
    app.requestEnroll();
    const { requestId } = JSON.parse((await app.pendingEnrollCommand())!.text.slice(PREFIX.length)) as { requestId: string };
    app.applyReply({ op: 'cloud-enrolled', requestId, deviceId, hostKey: 'K'.repeat(43), bootstrapKey: 'B'.repeat(43) }, true);
    await settled();
    expect(phone.saved().state).toMatchObject({ pinnedHostKey: 'K'.repeat(43), device: { publicKey: before }, rows: {}, cursor: null });
    expect(app.view().workspaces).toEqual([]);
  });

  it('Lock from the phone deletes the saved list', async () => {
    const { stack, phone, tokens } = await enrolledThenMacOff();
    const app = phone.app();
    await app.refresh(stack.relayUrl, tokens);
    const why: string[] = [];
    app.onCleared((w) => why.push(w));
    const lines = await app.lock(stack.relayUrl, tokens);
    await settled();
    expect(lines).toContain('Relay disconnected your cloud host.');
    expect(app.view()).toMatchObject({ notice: 'locked', workspaces: [], connected: false, syncedAt: null });
    expect(phone.saved().state).toMatchObject({ rows: {}, cards: [], cursor: null });
    expect(why).toEqual(['cleared']);
    expect(app.enrolledFor()).toBeNull();
    // Nothing reconnects and refills it.
    expect(await app.openSession(stack.relayUrl, tokens)).toBeNull();
    const restarted = phone.app();
    await restarted.hydrate();
    expect(restarted.view()).toMatchObject({ notice: 'locked', workspaces: [] });
  });

  /** What "Choose a desktop" would offer after a look, given what the relay lists. */
  const offered = (app: PhoneCloud, hosts: Parameters<typeof phoneCloudSectionRows>[0]) => phoneCloudSectionRows(hosts, app.view()).filter((r) => r.lockable);

  it('a Lock from the Mac with the app open ends final "locked", with no Lock button', async () => {
    const { stack, mac, phone, tokens } = await setup();
    const app = phone.app();
    await enrol(app, mac);
    await app.refresh(stack.relayUrl, tokens);
    expect(app.view().connected).toBe(true);
    await expect(lockCloud(mac)).resolves.toMatchObject({ relayDisconnect: true, hostConfirmed: true });
    await until(() => app.view().notice === 'locked' && !app.view().unproven, 5000, 'locked, by the host');
    expect(app.view().workspaces).toEqual([]);
    expect(app.enrolledFor()).toBeNull();
    const hosts = await app.refresh(stack.relayUrl, tokens);
    expect(offered(app, hosts)).toEqual([]);
    expect(phoneCloudSectionRows(hosts, app.view())).toEqual([]);
    expect(await app.openSession(stack.relayUrl, tokens)).toBeNull();
  });

  it('a Lock from the Mac with the app closed shows no Lock button, and says it is expected', async () => {
    const { stack, mac, phone, tokens } = await setup();
    const app = phone.app();
    await enrol(app, mac);
    await app.refresh(stack.relayUrl, tokens);
    app.close();
    await lockCloud(mac);
    const later = phone.app();
    const hosts = await later.refresh(stack.relayUrl, tokens);
    await settled();
    expect(hosts).toEqual([]);
    expect(later.view()).toMatchObject({ notice: 'gone', unproven: true });
    // No row, so no button to tap and no "Not locked" to read; a relay that goes quiet changes neither.
    expect(phoneCloudSectionRows(hosts, later.view())).toEqual([]);
    expect(phoneCloudSectionRows(null, later.view())).toEqual([]);
    expect(phoneCloudNoticeText({ notice: 'gone', unproven: true })).toContain('If you locked it from your Mac, this is expected.');
  });

  it('a Lock made elsewhere deletes the saved list at the next look', async () => {
    const { stack, mac, phone, tokens } = await setup();
    const app = phone.app();
    await enrol(app, mac);
    await app.refresh(stack.relayUrl, tokens);
    app.close();
    await lockCloud(mac);
    const later = phone.app();
    await later.refresh(stack.relayUrl, tokens);
    await settled();
    expect(later.view()).toMatchObject({ notice: 'gone', workspaces: [] });
    expect(phone.saved().state).toMatchObject({ rows: {}, cursor: null });
  });

  it('removing the phone deletes the saved list while it is connected', async () => {
    const { stack, mac, phone, tokens } = await setup();
    const app = phone.app();
    await enrol(app, mac);
    await app.refresh(stack.relayUrl, tokens);
    expect(app.view().workspaces).toHaveLength(2);
    await removeClient(mac, phone.saved().state!.device!.publicKey);
    await until(() => app.view().notice === 'removed', 5000, 'removed');
    await settled();
    expect(app.view().workspaces).toEqual([]);
    expect(phone.saved().state).toMatchObject({ rows: {}, cards: [], cursor: null });
  });

  it('removing the phone while it was closed deletes the saved list when it next connects, and it can be added again', async () => {
    const { stack, mac, phone, ids, tokens } = await setup();
    const app = phone.app();
    await enrol(app, mac);
    await app.refresh(stack.relayUrl, tokens);
    const oldKey = phone.saved().state!.device!.publicKey;
    app.close();
    await removeClient(mac, oldKey);

    const later = phone.app();
    await later.refresh(stack.relayUrl, tokens);
    await settled();
    expect(later.view()).toMatchObject({ notice: 'removed', workspaces: [] });
    expect(phone.saved().state).toMatchObject({ rows: {}, cursor: null });

    // A removed key never counts again, so adding the phone again makes a new one.
    await enrol(later, mac);
    expect(phone.saved().state!.device!.publicKey).not.toBe(oldKey);
    await later.refresh(stack.relayUrl, tokens);
    await until(() => later.view().workspaces.length === ids.length, 10_000, 'listed again');
    expect(later.view().notice).toBeNull();
  });

  /** A relay that answers the phone's handshake with its own unsealed `cloud_closed`. */
  const lie =
    (reason: string): MitmRule =>
    ({ conn, dir, msg }) => {
      if (dir !== 'up' || msg.type !== 'cloud_frame') return;
      conn.send('down', JSON.stringify({ type: 'cloud_closed', reason }));
      return 'drop';
    };

  it.each([
    ['removed', 'removed'],
    ['locked', 'locked'],
    ['forgotten', 'gone'],
  ] as const)('a relay that lies "%s" costs the saved list only: the key and pin stay, and the phone comes back', async (reason, notice) => {
    const { stack, phone, ids, tokens } = await enrolledThenMacOff();
    const key = phone.saved().state!.device!.publicKey;
    const pinned = phone.saved().state!.pinnedHostKey;
    const secret = [...phone.keychain.values()];
    const kept = () => {
      expect(phone.saved().state).toMatchObject({ pinnedHostKey: pinned, device: { publicKey: key } });
      expect([...phone.keychain.values()]).toEqual(secret);
      expect(phone.saved().deviceId).toBe(stack.deviceId);
    };
    mitm = new MitmRelay(stack.relayUrl);
    const through = await mitm.start();
    mitm.rules = [lie(reason)];

    const app = phone.app();
    const why: string[] = [];
    app.onCleared((w) => why.push(w));
    await app.refresh(through, tokens);
    await settled();
    expect(app.view()).toMatchObject({ notice, unproven: true, workspaces: [], connected: false });
    expect(phoneCloudNoticeText({ notice, unproven: true })).toMatch(/^The relay says .*checking/);
    // Still on the cloud as far as this phone knows, so Lock stays in reach.
    expect(app.enrolledFor()).toBe(stack.deviceId);
    kept();

    // Said again and again: the listeners (the asks feed reconnects on them) hear it once.
    await app.refresh(through, tokens);
    await app.refresh(through, tokens);
    await settled();
    expect(why).toEqual(['cleared']);

    // Tapping add during the lie changes neither, before or after a restart.
    app.requestEnroll();
    const { publicKey } = JSON.parse((await app.pendingEnrollCommand())!.text.slice(PREFIX.length)) as { publicKey: string };
    expect(publicKey).toBe(key);
    await settled();
    kept();
    app.close();
    const restarted = phone.app();
    await restarted.hydrate();
    expect(restarted.view()).toMatchObject({ notice, unproven: true });
    restarted.cancelEnroll();

    mitm.rules = [];
    await restarted.refresh(through, tokens);
    await until(() => restarted.view().workspaces.length === ids.length, 10_000, 'listed again');
    expect(restarted.view()).toMatchObject({ notice: null, unproven: false, connected: true });
    await settled();
    kept();
  });

  it('a removal the host seals is final, even when the relay said it first', async () => {
    const { stack, mac, phone, tokens } = await setup();
    const app = phone.app();
    await enrol(app, mac);
    await app.refresh(stack.relayUrl, tokens);
    await removeClient(mac, phone.saved().state!.device!.publicKey);
    await until(() => app.view().notice === 'removed', 5000, 'removed');
    // An "Add" tapped before the host has spoken would send the removed key again, so it is dropped then.
    app.requestEnroll();
    await app.refresh(stack.relayUrl, tokens);
    await until(() => !app.view().unproven, 5000, 'host said so');
    expect(app.view()).toMatchObject({ notice: 'removed', workspaces: [], enrollPending: false });
    expect(app.enrolledFor()).toBeNull();
    expect(await app.openSession(stack.relayUrl, tokens)).toBeNull();
  });

  it('a Lock only the relay confirmed keeps the key, the pin and the Lock to deliver', async () => {
    const { stack, phone, tokens } = await enrolledThenMacOff();
    const pinned = phone.saved().state!.pinnedHostKey;
    mitm = new MitmRelay(stack.relayUrl);
    const through = await mitm.start();
    // The host never hears anything.
    mitm.rules = [({ dir, msg }) => (dir === 'up' && msg.type === 'cloud_frame' ? 'drop' : undefined)];
    const app = phone.app();
    await app.lock(through, tokens);
    await settled();
    expect(app.view()).toMatchObject({ notice: 'locked', unproven: true, workspaces: [] });
    expect(app.enrolledFor()).toBe(stack.deviceId);
    expect(phone.saved().state?.pinnedHostKey).toBe(pinned);
    expect((phone.saved().state as { log?: { kind: string }[] }).log?.some((e) => e.kind === 'lock')).toBe(true);
  });

  it('offers the phone again when its key is gone from the keychain, and lists after it is added', async () => {
    const { stack, mac, phone, ids, tokens } = await setup();
    const first = phone.app();
    await enrol(first, mac);
    await first.refresh(stack.relayUrl, tokens);
    const oldKey = phone.saved().state!.device!.publicKey;
    const pinned = phone.saved().state!.pinnedHostKey;
    first.close();
    // An Android restore: the storage comes back, the keychain key does not.
    phone.keychain.clear();

    const app = phone.app();
    await app.hydrate();
    expect(app.view()).toMatchObject({ deviceId: null, workspaces: [] });
    expect(app.enrolledFor()).toBeNull();
    expect(phoneCloudOffer([{ deviceId: stack.deviceId, ownerBound: true }], app.view())).toMatchObject({ action: 'Add this phone' });

    await enrol(app, mac);
    expect(phone.saved().state!.device!.publicKey).not.toBe(oldKey);
    expect(phone.saved().state!.pinnedHostKey).toBe(pinned);
    await app.refresh(stack.relayUrl, tokens);
    await until(() => app.view().workspaces.length === ids.length, 10_000, 'listed');
  });

  it('can stop waiting for a Mac, and takes no late answer', async () => {
    const { mac, phone } = await setup(0);
    const app = phone.app();
    await app.hydrate();
    app.requestEnroll();
    const command = (await app.pendingEnrollCommand())!;
    expect(phoneCloudOffer([], app.view())).toMatchObject({ cancelable: true });
    app.cancelEnroll();
    expect(phoneCloudOffer([], app.view())).toBeNull();
    expect(await app.pendingEnrollCommand()).toBeNull();
    await macChannel(mac).answer(app, command);
    await settled();
    expect(app.view()).toMatchObject({ deviceId: null, enrollPending: false });
  });

  it('records the pairing that owns the host, not its token', async () => {
    const { stack, phone, tokens } = await enrolledThenMacOff(1);
    const app = phone.app();
    await app.refresh(stack.relayUrl, tokens);
    await settled();
    const saved = phone.storage.get(STORE_KEY)!;
    expect(hasPairing((JSON.parse(saved) as { ownerPairing: string }).ownerPairing, tokens)).toBe(true);
    expect(saved).not.toContain(tokens[0]!);
  });

  it('keeps the local audit copy small while the host key stays wrong', async () => {
    const { stack, phone, tokens } = await enrolledThenMacOff(1);
    mitm = new MitmRelay(stack.relayUrl);
    const through = await mitm.start();
    mitm.impersonateHost();
    const app = phone.app();
    const audit = () => (phone.saved().state as unknown as { localAudit: { event: string }[] }).localAudit;
    await app.refresh(through, tokens);
    await settled();
    const after = audit().length;
    expect(audit().map((r) => r.event)).toContain('host-key-mismatch');
    for (let i = 0; i < 3; i++) {
      // The impostor answers each new handshake, so every pass is refused and noted again.
      for (const conn of mitm.conns) conn.fakeHost = null;
      await app.refresh(through, tokens);
    }
    await settled();
    expect(audit().length).toBe(after);
  });

  it('forgetting every paired Mac deletes the saved list, and keeps the pin even before the app had read it', async () => {
    const { phone } = await enrolledThenMacOff();
    const pinned = phone.saved().state!.pinnedHostKey;
    const app = phone.app();
    const why: string[] = [];
    app.onCleared((w) => why.push(w));
    await app.forgetPairings();
    await settled();
    expect(app.view().workspaces).toEqual([]);
    expect(phone.saved().state).toMatchObject({ rows: {}, cursor: null });
    expect(why).toEqual(['unpaired']);
    expect(phone.saved().state!.pinnedHostKey).toBe(pinned);
  });
});

/** A relay that only lists: each session token's hosts, `refused`, or null for one that gets no answer. */
type Listing = Record<string, string[] | 'refused' | null>;
function listingRelay(answers: Listing) {
  return () => {
    const on: Record<string, ((event: { data: string }) => void)[]> = {};
    const emit = (type: string, data = '') => queueMicrotask(() => on[type]?.forEach((f) => f({ data })));
    emit('open');
    return {
      readyState: 1,
      addEventListener: (type: string, f: (event: { data: string }) => void) => void (on[type] ??= []).push(f),
      send: (raw: string) => {
        const ids = answers[(JSON.parse(raw) as { sessionTokens: string[] }).sessionTokens[0]!];
        if (ids === null) emit('close');
        else emit('message', JSON.stringify(ids === 'refused' ? { type: 'error', message: 'sign in required' } : { type: 'cloud_hosts', hosts: ids!.map((deviceId) => ({ deviceId })) }));
      },
      close: () => {},
    };
  };
}

describe('C8: which pairing can say the host is gone', () => {
  const find = (answers: Listing, owner: string | null) =>
    findOwnerPairing(listingRelay(answers) as never, 'ws://relay', Object.keys(answers), 'cloud-x', owner);

  it('takes only the owner’s answer', async () => {
    const found = await find({ other: [], mine: ['cloud-x'] }, null);
    expect(found).toMatchObject({ listed: true, gone: false });
    // The owner does not answer: another pairing's "not mine" says nothing.
    expect(await find({ other: [], mine: null }, found.owner)).toMatchObject({ gone: false });
    // The owner answers without it: gone, whatever the others do.
    expect(await find({ other: null, mine: [] }, found.owner)).toMatchObject({ gone: true });
  });

  it('asks the others when the relay refuses the owner, so a forgotten pairing does not keep the list', async () => {
    const { owner } = await find({ other: [], mine: ['cloud-x'] }, null);
    expect(await find({ other: [], mine: 'refused' }, owner)).toMatchObject({ gone: true });
    expect(await find({ other: ['cloud-x'], mine: 'refused' }, owner)).toMatchObject({ listed: true, gone: false });
    expect(await find({ other: null, mine: 'refused' }, owner)).toMatchObject({ gone: false });
    // No pairing left that the relay knows: nothing was said either way.
    expect(await find({ mine: 'refused' }, owner)).toMatchObject({ gone: false });
  });

  it('needs every pairing to answer while the owner is not known', async () => {
    expect(await find({ a: [], b: null }, null)).toMatchObject({ gone: false });
    expect(await find({ a: [], b: [] }, null)).toMatchObject({ gone: true });
  });
});

describe('C8: the local audit copy', () => {
  it('folds a repeated row into one and keeps the newest rows', () => {
    const row = (time: number, event: string, n = 0) => ({ time, event, data: { n } });
    expect(compactAudit([row(1, 'a'), row(2, 'a'), row(3, 'a', 1)])).toEqual([row(2, 'a'), row(3, 'a', 1)]);
    const many = compactAudit(Array.from({ length: 500 }, (_, i) => row(i, 'a', i)));
    expect(many).toHaveLength(200);
    expect(many.at(-1)!.time).toBe(499);
  });
});

describe('C8: what the phone offers and lists', () => {
  const none = { deviceId: null, notice: null, enrollPending: false, offerDismissed: null };
  const host = [{ deviceId: 'cloud-x', ownerBound: true }];

  it('offers this phone to an approved host, once, and stays quiet otherwise', () => {
    expect(phoneCloudOffer(host, none)).toMatchObject({ action: 'Add this phone', dismissable: true });
    expect(phoneCloudOffer([{ deviceId: 'cloud-x', ownerBound: false }], none)).toBeNull();
    expect(phoneCloudOffer([], none)).toBeNull();
    expect(phoneCloudOffer(host, { ...none, deviceId: 'cloud-x' })).toBeNull();
    expect(phoneCloudOffer(host, { ...none, offerDismissed: 'cloud-x' })).toBeNull();
    // A new host is offered even after "Not now" to the old one.
    expect(phoneCloudOffer(host, { ...none, deviceId: 'cloud-old', offerDismissed: 'cloud-old' })).toMatchObject({ action: 'Add this phone' });
    expect(phoneCloudOffer(host, { ...none, enrollPending: true })).toMatchObject({ action: null });
    expect(phoneCloudOffer(host, { ...none, deviceId: 'cloud-x', notice: 'removed' })).toEqual({ text: PHONE_CLOUD_NOTICE_TEXT.removed, action: 'Add this phone again', dismissable: true });
  });

  it('lists saved rows newest first, without archived ones, saying what each waits on', () => {
    const row = (workspaceId: string, updatedAt: number, extra: object = {}) => ({ workspaceId, title: '', machine: 'stopped', lifecycle: 'live' as const, setup: null, chats: {}, asks: {}, sources: {}, outOfDate: false, updatedAt, ...extra });
    const ask = { askId: 'q', chatId: 'c', header: 'Ship?', options: [], resolvedBy: null, answer: null, at: 1, resolvedAt: null };
    const chat = { chatId: 'c', turn: { turnId: 't', state: 'running' }, archived: false, owner: null, queued: 0 };
    expect(
      phoneCloudWorkspaces({
        a: row('a', 1, { asks: { q: ask } }),
        b: row('b', 3, { title: 'Fix it', machine: 'started', chats: { c: chat } }),
        c: row('c', 2, { lifecycle: 'archived' }),
        d: row('d', 0),
      }),
    ).toEqual([
      { id: 'b', title: 'Fix it', meta: 'Working' },
      { id: 'a', title: 'a', meta: 'Waiting on you' },
      { id: 'd', title: 'd', meta: '' }, // a machine that is down says nothing about the work
    ]);
  });
});
