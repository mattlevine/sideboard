import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapKeyPair, generateOwnerSecret, generateSigningKeyPair } from '../cloud/keys.js';
import { computeLogState, signLogEntry, signOwnerBound } from '../cloud/revocation-log.js';
import { REMOTE_RELAY_PATH } from '../remote/protocol.js';
import { RelayAccountStore } from './accounts.js';
import { CloudRelayHub } from './cloud-hub.js';
import { enrollRemoteCloudHost, setRemoteCloudBootstrap } from './cloud-http.js';
import { RelayCloudStore } from './cloud-store.js';
import { boundedSend } from './server-util.js';
import { startRelayServer, type RelayServerHandle } from './server.js';
import { connect, type Sock } from './cloud-test-socket.js';

/**
 * Review findings on S1a (#593). Each test drives the relay as it runs in
 * production (real server, real sockets) unless the finding is about one class.
 */
describe('relay cloud review fixes (S1a)', () => {
  let dir: string;
  let handle: RelayServerHandle;
  let accounts: RelayAccountStore;
  let origin: string;
  let wsUrl: string;
  let macToken: string;
  let accountId: string;
  const sockets: Sock[] = [];
  const open = async () => {
    const s = await connect(wsUrl);
    sockets.push(s);
    return s;
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'relay-review-'));
    const path = join(dir, 'accounts.sqlite');
    handle = await startRelayServer({ skipSocketMode: true, port: 0, host: '127.0.0.1', accountsPath: path, onLog: () => {} });
    accounts = new RelayAccountStore(path);
    const signed = accounts.signIn({ issuer: 'https://github.com', subject: '1', email: 'a@example.com', emailVerified: true });
    macToken = signed.credential;
    accountId = signed.accountId;
    origin = `http://127.0.0.1:${handle.port}`;
    wsUrl = `ws://127.0.0.1:${handle.port}${REMOTE_RELAY_PATH}`;
  });

  afterEach(async () => {
    for (const s of sockets.splice(0)) s.close();
    accounts.close();
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function enrolled(ownerSecret = generateOwnerSecret()) {
    const identity = generateSigningKeyPair();
    const enrollment = await enrollRemoteCloudHost({
      accountToken: macToken,
      origin,
      label: 'c',
      bootstrapKey: bootstrapKeyPair(ownerSecret).publicKey,
    });
    const host = await open();
    host.send({ type: 'host_register', kind: 'cloud', deviceId: enrollment.deviceId, deviceLabel: 'c', hostSecret: 'h'.repeat(40), identityKey: identity.publicKey, enrollToken: enrollment.enrollToken });
    await host.waitFor('registered');
    const mac = await open();
    mac.send({ type: 'cloud_attach', deviceId: enrollment.deviceId, accountToken: macToken });
    const attached = await mac.waitFor('cloud_attached');
    return { host, mac, identity, deviceId: enrollment.deviceId, ownerSecret, channel: attached.channel as string };
  }

  it('anchors owner-bound to the bootstrap key the deploying Mac enrolled (finding 1)', async () => {
    const { mac, identity, deviceId, ownerSecret } = await enrolled();
    // A claimant with attach rights co-signs with a secret of its own.
    const claimant = generateSigningKeyPair();
    const claim = signOwnerBound({ ownerSecretKey: claimant.secretKey, ownerSecret: generateOwnerSecret(), host: identity.publicKey, counter: 1, time: 1 });
    mac.send({ type: 'cloud_log_append', entries: [claim] });
    expect((await mac.waitFor('cloud_log_ack')).refused).toEqual([{ id: claim.id, reason: 'bootstrap not accepted' }]);
    // Re-pair before the commit moves the anchor; the old secret then no longer binds.
    const next = generateOwnerSecret();
    await setRemoteCloudBootstrap({ accountToken: macToken, origin, deviceId, bootstrapKey: bootstrapKeyPair(next).publicKey });
    const owner = generateSigningKeyPair();
    const stale = signOwnerBound({ ownerSecretKey: owner.secretKey, ownerSecret, host: identity.publicKey, counter: 1, time: 2 });
    const fresh = signOwnerBound({ ownerSecretKey: owner.secretKey, ownerSecret: next, host: identity.publicKey, counter: 2, time: 3 });
    mac.send({ type: 'cloud_log_append', entries: [stale, fresh] });
    const ack = await mac.waitFor('cloud_log_ack');
    expect(ack.accepted).toEqual([fresh.id]);
    expect(ack.committed).toBe(true);
    // After the commit the anchor is frozen.
    await expect(setRemoteCloudBootstrap({ accountToken: macToken, origin, deviceId, bootstrapKey: bootstrapKeyPair(generateOwnerSecret()).publicKey })).rejects.toThrow('already approved');
  });

  it('keeps a lock the host applied, even after a stale removal of its signer (finding 2)', async () => {
    const { host, mac, identity, ownerSecret } = await enrolled();
    const owner = generateSigningKeyPair();
    const phone = generateSigningKeyPair();
    const bound = signOwnerBound({ ownerSecretKey: owner.secretKey, ownerSecret, host: identity.publicKey, counter: 1, time: 1 });
    const add = signLogEntry(owner.secretKey, { host: identity.publicKey, counter: 2, kind: 'add-client', target: { client: phone.publicKey, label: 'P' }, time: 2 });
    const lock = signLogEntry(phone.secretKey, { host: identity.publicKey, counter: 1, kind: 'lock', target: {}, time: 3 });
    mac.send({ type: 'cloud_log_append', entries: [bound, add, lock] });
    expect((await mac.waitFor('cloud_log_ack')).accepted).toHaveLength(3);
    // The host applied the lock (its ledger says so), then the owner removes the phone from a stale copy.
    host.send({ type: 'cloud_ledger_put', ledger: JSON.stringify({ v: 1, seq: 1, head: 'h1', entries: [{ seq: 1, kind: 'applied', data: { ids: lock.id } }] }) });
    await host.waitFor('cloud_ledger_ack');
    const stale = signLogEntry(owner.secretKey, { host: identity.publicKey, counter: 3, kind: 'remove-client', target: { client: phone.publicKey, upTo: 0, ids: [] }, time: 4 });
    mac.send({ type: 'cloud_log_append', entries: [stale] });
    await mac.waitFor('cloud_log_ack');
    mac.send({ type: 'cloud_forget', lockId: lock.id });
    expect((await mac.waitFor('cloud_forgotten')).deviceId).toBeTruthy();
  });

  it('forgets a locked host even after the host closed the client’s channel (check 11, relay half)', async () => {
    const { host, mac, identity, ownerSecret, channel, deviceId } = await enrolled();
    const owner = generateSigningKeyPair();
    const bound = signOwnerBound({ ownerSecretKey: owner.secretKey, ownerSecret, host: identity.publicKey, counter: 1, time: 1 });
    const lock = signLogEntry(owner.secretKey, { host: identity.publicKey, counter: 2, kind: 'lock', target: {}, time: 2 });
    mac.send({ type: 'cloud_log_append', entries: [bound, lock] });
    await mac.waitFor('cloud_log_ack');
    // The host stops answering on lock and closes every channel.
    host.send({ type: 'cloud_close', channel, reason: 'locked' });
    await mac.waitFor('cloud_closed');
    mac.send({ type: 'cloud_forget', lockId: lock.id, deviceId, accountToken: macToken });
    expect((await mac.waitFor('cloud_forgotten')).deviceId).toBe(deviceId);
  });

  it('stores revoke-connector and a later release’s kind from an enrolled client, and refuses a stranger’s (check 31, relay half)', async () => {
    const { host, mac, identity, ownerSecret } = await enrolled();
    const owner = generateSigningKeyPair();
    const phone = generateSigningKeyPair();
    const stranger = generateSigningKeyPair();
    const h = identity.publicKey;
    const bound = signOwnerBound({ ownerSecretKey: owner.secretKey, ownerSecret, host: h, counter: 1, time: 1 });
    const add = signLogEntry(owner.secretKey, { host: h, counter: 2, kind: 'add-client', target: { client: phone.publicKey, label: 'P' }, time: 2 });
    const connector = signLogEntry(phone.secretKey, { host: h, counter: 1, kind: 'revoke-connector', target: { grantId: 'g-1' }, time: 3 });
    const future = signLogEntry(phone.secretKey, { host: h, counter: 2, kind: 'pause-assistants', target: { until: 9, why: 'later release' }, time: 4 });
    mac.send({ type: 'cloud_log_append', entries: [bound, add, connector, future] });
    expect((await mac.waitFor('cloud_log_ack')).accepted).toHaveLength(4);
    // A device that is not enrolled gets neither kind in.
    const strangers = [
      signLogEntry(stranger.secretKey, { host: h, counter: 1, kind: 'revoke-connector', target: { grantId: 'g-2' }, time: 5 }),
      signLogEntry(stranger.secretKey, { host: h, counter: 2, kind: 'pause-assistants', target: { until: 9 }, time: 6 }),
    ];
    mac.send({ type: 'cloud_log_append', entries: strangers });
    expect((await mac.waitFor('cloud_log_ack')).refused).toEqual(strangers.map((e) => ({ id: e.id, reason: 'not enrolled' })));
    // An unknown kind's target over the size limit does not even parse (the relay parses with the same code).
    expect(() => signLogEntry(phone.secretKey, { host: h, counter: 3, kind: 'pause-assistants', target: { pad: 'x'.repeat(4000) }, time: 7 })).toThrow();
    // The relay's copy, as the host reads it after a restart.
    host.send({ type: 'cloud_log_fetch' });
    const stored = (await host.waitFor('cloud_log')).entries as { id: string }[];
    expect(stored.map((e) => e.id).sort()).toEqual([bound.id, add.id, connector.id, future.id].sort());
    // The log logic counts the unknown kind but gives it no effect.
    const keys = new Set([bootstrapKeyPair(ownerSecret).publicKey]);
    const withFuture = computeLogState([bound, add, connector, future], { host: h, bootstrapKeys: keys });
    const without = computeLogState([bound, add, connector], { host: h, bootstrapKeys: keys });
    expect(withFuture.revokedConnectors).toEqual(['g-1']);
    expect(withFuture.valid.has(future.id)).toBe(true);
    expect({ ...withFuture, valid: null }).toEqual({ ...without, valid: null });
  });

  it('gives a removed phone’s own self-removal no effect (finding 2)', async () => {
    const { mac, identity, ownerSecret } = await enrolled();
    const owner = generateSigningKeyPair();
    const phone = generateSigningKeyPair();
    const bound = signOwnerBound({ ownerSecretKey: owner.secretKey, ownerSecret, host: identity.publicKey, counter: 1, time: 1 });
    const add = signLogEntry(owner.secretKey, { host: identity.publicKey, counter: 2, kind: 'add-client', target: { client: phone.publicKey, label: 'P' }, time: 2 });
    const revoke = signLogEntry(phone.secretKey, { host: identity.publicKey, counter: 1, kind: 'revoke-secret', target: { secret: 'K', version: 1 }, time: 3 });
    const remove = signLogEntry(owner.secretKey, { host: identity.publicKey, counter: 3, kind: 'remove-client', target: { client: phone.publicKey, upTo: 1, ids: [revoke.id] }, time: 4 });
    mac.send({ type: 'cloud_log_append', entries: [bound, add, revoke, remove] });
    expect((await mac.waitFor('cloud_log_ack')).accepted).toHaveLength(4);
    // A self-removal the owner never listed would shrink the kept set to nothing.
    const leave = signLogEntry(phone.secretKey, { host: identity.publicKey, counter: 2, kind: 'remove-client', target: { client: phone.publicKey, upTo: 2, ids: [] }, time: 5 });
    mac.send({ type: 'cloud_log_append', entries: [leave] });
    expect((await mac.waitFor('cloud_log_ack')).refused).toEqual([{ id: leave.id, reason: 'device removed' }]);
    // Any holder that has the entry (a client keeps every entry it saw) must compute the same: K stays revoked.
    const state = computeLogState([bound, add, revoke, remove, leave], { host: identity.publicKey, bootstrapKeys: new Set([bootstrapKeyPair(ownerSecret).publicKey]) });
    expect(state.revoked).toEqual(['K@1']);
    expect(state.valid.has(leave.id)).toBe(false);
  });

  it('really closes a channel the host closed (finding 3)', async () => {
    const { host, mac, channel, deviceId } = await enrolled();
    host.send({ type: 'cloud_close', channel, reason: 'removed' });
    expect((await mac.waitFor('cloud_closed')).reason).toBe('removed');
    mac.send({ type: 'cloud_frame', frame: 'after-close' });
    expect((await mac.waitFor('error')).message).toBe('attach to the cloud host first');
    expect(host.seen('cloud_frame')).toEqual([]);
    // A reconnecting host is not told to reopen it.
    host.close();
    const again = await open();
    again.send({ type: 'host_register', kind: 'cloud', deviceId, deviceLabel: 'c', hostSecret: 'h'.repeat(40), identityKey: (await import('../cloud/keys.js')).generateSigningKeyPair().publicKey });
    await again.waitFor('registered').catch(() => undefined);
    expect(again.seen('cloud_open')).toEqual([]);
  });

  it('drops an attachment once its Mac credential or phone session is revoked (finding 3)', async () => {
    const { mac } = await enrolled();
    accounts.logout(macToken);
    mac.send({ type: 'cloud_log_fetch' });
    expect((await mac.waitFor('cloud_closed')).reason).toBe('sign in required');
    expect(mac.seen('cloud_log')).toEqual([]);

    const fresh = accounts.signIn({ issuer: 'https://github.com', subject: '1', email: 'a@example.com', emailVerified: true }).credential;
    accounts.authorizeHost({ accountToken: fresh, deviceId: 'mac-1', deviceLabel: 'M', hostSecret: 's' });
    accounts.savePhoneSession('mac-1', 'old-session');
    const phone = await open();
    const rows = await fetch(`${origin}/remote/cloud`, { headers: { Authorization: `Bearer ${fresh}` } }).then((r) => r.json() as Promise<{ hosts: { deviceId: string }[] }>);
    phone.send({ type: 'cloud_attach', deviceId: rows.hosts[0]!.deviceId, sessionTokens: ['old-session'] });
    await phone.waitFor('cloud_attached');
    accounts.savePhoneSession('mac-1', 'new-session');
    phone.send({ type: 'cloud_log_fetch' });
    expect((await phone.waitFor('cloud_closed')).reason).toBe('sign in required');
  });

  it('bounds what one socket can make the relay do (finding 4)', async () => {
    const s = await open();
    s.send({ type: 'cloud_frame', frame: 'x'.repeat(9 * 1024 * 1024) });
    expect(await s.closed).toBe(1009);
    // A peer that stops reading is cut off instead of growing the send queue.
    let closed = false;
    const fake = { readyState: 1, OPEN: 1, bufferedAmount: 64 * 1024 * 1024, send: () => {}, terminate: () => (closed = true) };
    boundedSend(fake, 'more');
    expect(closed).toBe(true);
  });

  it('answers with an error instead of throwing when the store fails (finding 4)', () => {
    const failing = new Proxy({} as RelayCloudStore, {
      get: () => () => {
        throw new Error('database is locked');
      },
    });
    const hub = new CloudRelayHub(failing);
    const sent: string[] = [];
    const socket = { send: (d: string) => sent.push(d), close: () => {} };
    expect(() => hub.handle(socket, JSON.stringify({ type: 'cloud_list', accountToken: 'x' }))).not.toThrow();
    expect(JSON.parse(sent[0]!)).toEqual({ type: 'error', message: 'cloud relay error' });
  });

  it('sweeps each row on its own: a store error on one row skips neither the others nor the tombstone purge (review of #593)', async () => {
    const path = join(dir, 'sweep.sqlite');
    const acc = new RelayAccountStore(path);
    const token = acc.signIn({ issuer: 'https://github.com', subject: '8', email: null, emailVerified: false }).credential;
    const store = new RelayCloudStore(path);
    const enrollment = store.enroll(token, 'c', bootstrapKeyPair(generateOwnerSecret()).publicKey);
    if (!enrollment.ok) throw new Error(enrollment.message);
    const logs: string[] = [];
    const hub = new CloudRelayHub(store, { onLog: (l) => logs.push(l), timings: { sweepMs: 20 } });
    const sent: string[] = [];
    const sock = () => ({ send: (d: string) => sent.push(d), close: () => {} });
    hub.handle(sock(), JSON.stringify({ type: 'host_register', kind: 'cloud', deviceId: enrollment.deviceId, deviceLabel: 'c', hostSecret: 'h'.repeat(40), identityKey: generateSigningKeyPair().publicKey, enrollToken: enrollment.enrollToken }));
    hub.handle(sock(), JSON.stringify({ type: 'cloud_attach', deviceId: enrollment.deviceId, accountToken: token }));
    expect(sent.map((d) => (JSON.parse(d) as { type: string }).type)).toEqual(expect.arrayContaining(['registered', 'cloud_attached']));
    // Every per-row read fails; the purge must still run on each sweep.
    store.device = () => {
      throw new Error('database is locked');
    };
    let purged = 0;
    const purge = store.tombstones.purge.bind(store.tombstones);
    store.tombstones.purge = (now?: number) => {
      purged += 1;
      return purge(now);
    };
    await new Promise((r) => setTimeout(r, 120));
    hub.stop();
    expect(purged).toBeGreaterThan(1);
    expect(logs.filter((l) => l.includes('database is locked')).length).toBeGreaterThanOrEqual(2);
    store.close?.();
    acc.close();
  });

  it('keeps Lock and removal available when the log is full (finding 5)', async () => {
    const path = join(dir, 'small.sqlite');
    const acc = new RelayAccountStore(path);
    const token = acc.signIn({ issuer: 'https://github.com', subject: '9', email: null, emailVerified: false }).credential;
    const store = new RelayCloudStore(path, { maxEntries: 6 });
    const ownerSecret = generateOwnerSecret();
    const enrollment = store.enroll(token, 'c', bootstrapKeyPair(ownerSecret).publicKey);
    if (!enrollment.ok) throw new Error(enrollment.message);
    const identity = generateSigningKeyPair();
    expect(store.register({ deviceId: enrollment.deviceId, hostSecret: 'h'.repeat(40), identityKey: identity.publicKey, enrollToken: enrollment.enrollToken }).ok).toBe(true);
    const owner = generateSigningKeyPair();
    const phone = generateSigningKeyPair();
    const host = identity.publicKey;
    const entries = [
      signOwnerBound({ ownerSecretKey: owner.secretKey, ownerSecret, host, counter: 1, time: 1 }),
      signLogEntry(owner.secretKey, { host, counter: 2, kind: 'add-client', target: { client: phone.publicKey, label: 'P' }, time: 2 }),
    ];
    const revokes = Array.from({ length: 300 }, (_, i) => signLogEntry(phone.secretKey, { host, counter: i + 1, kind: 'revoke-secret', target: { secret: `S${i}`, version: 1 }, time: 3 }));
    store.appendLog(enrollment.deviceId, [...entries, ...revokes]);
    const lock = signLogEntry(owner.secretKey, { host, counter: 3, kind: 'lock', target: {}, time: 4 });
    const remove = signLogEntry(owner.secretKey, { host, counter: 4, kind: 'remove-client', target: { client: phone.publicKey, upTo: 300, ids: revokes.map((r) => r.id) }, time: 5 });
    const result = store.appendLog(enrollment.deviceId, [remove, lock])!;
    expect(result.refused).toEqual([]);
    expect(store.lockIsValid(enrollment.deviceId, lock.id)).toBe(true);
    store.close();
    acc.close();
  });

  it('deletes cloud records with the account, and re-checks authorization before forget (finding 6)', async () => {
    const { host, deviceId } = await enrolled();
    // HTTP forget: the credential is revoked while the body is still arriving.
    const status = await new Promise<number>((resolve) => {
      const req = request(`${origin}/remote/cloud/forget`, { method: 'POST', headers: { Authorization: `Bearer ${macToken}`, 'Content-Type': 'application/json' } }, (res) => resolve(res.statusCode ?? 0));
      req.write('{"deviceId":');
      setTimeout(() => {
        accounts.logout(macToken);
        req.end(JSON.stringify(deviceId) + '}');
      }, 100);
    });
    expect(status).toBe(401);
    // Account deletion takes the cloud host, its credential and any enrollment with it.
    const fresh = accounts.signIn({ issuer: 'https://github.com', subject: '1', email: 'a@example.com', emailVerified: true }).credential;
    const rows = await fetch(`${origin}/remote/cloud`, { headers: { Authorization: `Bearer ${fresh}` } }).then((r) => r.json() as Promise<{ hosts: unknown[] }>);
    expect(rows.hosts).toHaveLength(1);
    accounts.revokeAccount(accountId);
    host.close();
    const back = await open();
    back.send({ type: 'host_register', kind: 'cloud', deviceId, deviceLabel: 'c', hostSecret: 'h'.repeat(40), identityKey: generateSigningKeyPair().publicKey });
    expect((await back.waitFor('error')).message).toMatch(/not enrolled/);
  });
});
