import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { generateOwnerSecret, generateSigningKeyPair } from '../cloud/keys.js';
import { signLogEntry, signOwnerBound } from '../cloud/revocation-log.js';
import { REMOTE_RELAY_PATH } from '../remote/protocol.js';
import { RelayAccountStore } from './accounts.js';
import { enrollRemoteCloudHost, forgetRemoteCloudHost, listRemoteCloudHosts, relayCloudFeatures } from './cloud-http.js';
import { startRelayServer, type RelayServerHandle } from './server.js';

type Sock = {
  send(message: unknown): void;
  waitFor(type: string, timeoutMs?: number): Promise<Record<string, unknown>>;
  seen(type: string): Record<string, unknown>[];
  closed: Promise<number>;
  close(): void;
};

function connect(url: string): Promise<Sock> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const all: Record<string, unknown>[] = [];
    const waiters: Array<{ type: string; from: number; done: (m: Record<string, unknown>) => void }> = [];
    let closedResolve: (code: number) => void = () => {};
    const closed = new Promise<number>((r) => (closedResolve = r));
    ws.on('close', (code) => closedResolve(code));
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data)) as Record<string, unknown>;
      all.push(msg);
      for (const w of [...waiters]) {
        if (msg.type === w.type) {
          waiters.splice(waiters.indexOf(w), 1);
          w.done(msg);
        }
      }
    });
    ws.on('error', reject);
    ws.on('open', () => {
      let cursor = 0;
      resolve({
        send: (message) => ws.send(JSON.stringify(message)),
        waitFor: (type, timeoutMs = 3000) => {
          const idx = all.findIndex((m, i) => i >= cursor && m.type === type);
          if (idx >= 0) {
            cursor = idx + 1;
            return Promise.resolve(all[idx]!);
          }
          return new Promise((done, deny) => {
            const timer = setTimeout(() => deny(new Error(`timed out waiting for ${type}`)), timeoutMs);
            waiters.push({
              type,
              from: cursor,
              done: (m) => {
                clearTimeout(timer);
                cursor = all.length;
                done(m);
              },
            });
          });
        },
        seen: (type) => all.filter((m) => m.type === type),
        closed,
        close: () => ws.close(),
      });
    });
  });
}

describe('relay cloud devices (S1a)', () => {
  let dir: string;
  let handle: RelayServerHandle;
  let accounts: RelayAccountStore;
  let wsUrl: string;
  let origin: string;
  let macToken: string;
  const sockets: Sock[] = [];
  const open = async () => {
    const s = await connect(wsUrl);
    sockets.push(s);
    return s;
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'relay-cloud-'));
    const path = join(dir, 'accounts.sqlite');
    handle = await startRelayServer({ skipSocketMode: true, port: 0, host: '127.0.0.1', accountsPath: path, onLog: () => {} });
    accounts = new RelayAccountStore(path);
    macToken = accounts.signIn({ issuer: 'https://github.com', subject: '1', email: 'a@example.com', emailVerified: true }).credential;
    origin = `http://127.0.0.1:${handle.port}`;
    wsUrl = `ws://127.0.0.1:${handle.port}${REMOTE_RELAY_PATH}`;
  });

  afterEach(async () => {
    for (const s of sockets.splice(0)) s.close();
    accounts.close();
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function enrolledHost(identity = generateSigningKeyPair()) {
    const enrollment = await enrollRemoteCloudHost({ accountToken: macToken, origin, label: 'My cloud' });
    const hostSecret = 'h'.repeat(40);
    const host = await open();
    host.send({ type: 'host_register', kind: 'cloud', deviceId: enrollment.deviceId, deviceLabel: 'x', hostSecret, identityKey: identity.publicKey, enrollToken: enrollment.enrollToken });
    await host.waitFor('registered');
    return { host, identity, hostSecret, deviceId: enrollment.deviceId, enrollToken: enrollment.enrollToken };
  }

  it('advertises device-kinds and enroll on /health', async () => {
    expect(await relayCloudFeatures(origin)).toEqual(['device-kinds', 'enroll']);
  });

  it('enrolls one cloud host per account, outside the Mac cap, with a single-use token', async () => {
    for (let i = 0; i < 3; i++) {
      expect(accounts.authorizeHost({ accountToken: macToken, deviceId: `mac-${i}`, deviceLabel: 'Mac', hostSecret: `s${i}` }).ok).toBe(true);
    }
    await expect(enrollRemoteCloudHost({ accountToken: 'nope', origin, label: 'x' })).rejects.toThrow('sign in required');
    const { deviceId, enrollToken, identity, hostSecret } = await enrolledHost();
    expect(accounts.listMacs(macToken)).toHaveLength(3);
    await expect(enrollRemoteCloudHost({ accountToken: macToken, origin, label: 'again' })).rejects.toThrow(/already has a cloud host/);

    // The token is spent: another secret cannot register with it.
    const thief = await open();
    thief.send({ type: 'host_register', kind: 'cloud', deviceId, deviceLabel: 'x', hostSecret: 'z'.repeat(40), identityKey: identity.publicKey, enrollToken });
    expect((await thief.waitFor('error')).message).toBe('host secret rejected');

    // Later boots use the host secret alone.
    const again = await open();
    again.send({ type: 'host_register', kind: 'cloud', deviceId, deviceLabel: 'x', hostSecret, identityKey: identity.publicKey });
    expect((await again.waitFor('registered')).deviceId).toBe(deviceId);

    const rows = await listRemoteCloudHosts({ accountToken: macToken, origin });
    expect(rows).toMatchObject([{ deviceId, deviceLabel: 'My cloud', online: true, ownerBound: false }]);
  });

  it('refuses an unknown or expired enrollment', async () => {
    const host = await open();
    host.send({ type: 'host_register', kind: 'cloud', deviceId: 'cloud-x', deviceLabel: 'x', hostSecret: 'h'.repeat(40), identityKey: generateSigningKeyPair().publicKey, enrollToken: 'made-up' });
    expect((await host.waitFor('error')).message).toBe('enrollment token rejected');
  });

  it('routes frames per channel between the host and each attached client', async () => {
    const { host, deviceId } = await enrolledHost();
    accounts.authorizeHost({ accountToken: macToken, deviceId: 'mac-1', deviceLabel: 'Mac', hostSecret: 's' });
    accounts.savePhoneSession('mac-1', 'phone-session-token');

    const mac = await open();
    mac.send({ type: 'cloud_attach', deviceId, accountToken: macToken });
    const macAttached = await mac.waitFor('cloud_attached');
    const phone = await open();
    phone.send({ type: 'cloud_attach', deviceId, sessionTokens: ['phone-session-token'] });
    const phoneAttached = await phone.waitFor('cloud_attached');
    expect(phoneAttached.channel).not.toBe(macAttached.channel);
    const opened = [(await host.waitFor('cloud_open')).channel, (await host.waitFor('cloud_open')).channel];
    expect(opened.sort()).toEqual([macAttached.channel, phoneAttached.channel].sort());

    phone.send({ type: 'cloud_frame', frame: 'cipher-1' });
    expect(await host.waitFor('cloud_frame')).toMatchObject({ channel: phoneAttached.channel, frame: 'cipher-1' });
    host.send({ type: 'cloud_frame', channel: macAttached.channel, frame: 'cipher-2' });
    expect((await mac.waitFor('cloud_frame')).frame).toBe('cipher-2');
    expect(phone.seen('cloud_frame')).toHaveLength(0);

    // The host closes one channel (a removed client): only that client hears it.
    host.send({ type: 'cloud_close', channel: phoneAttached.channel, reason: 'removed' });
    expect((await phone.waitFor('cloud_closed')).reason).toBe('removed');

    // Another account cannot attach.
    const other = accounts.signIn({ issuer: 'https://github.com', subject: '2', email: null, emailVerified: false }).credential;
    const stranger = await open();
    stranger.send({ type: 'cloud_attach', deviceId, accountToken: other });
    expect((await stranger.waitFor('error')).message).toBe('cloud host not found');

    mac.close();
    expect((await host.waitFor('cloud_close')).channel).toBe(macAttached.channel);
  });

  it('merges the revocation log by union and keeps the first owner-bound (check 22, relay half) (check 16, relay half)', async () => {
    const { host, deviceId, identity } = await enrolledHost();
    const owner = generateSigningKeyPair();
    const ownerSecret = generateOwnerSecret();
    const bound = signOwnerBound({ ownerSecretKey: owner.secretKey, ownerSecret, host: identity.publicKey, counter: 1, time: 1 });
    const mac = await open();
    mac.send({ type: 'cloud_attach', deviceId, accountToken: macToken });
    await mac.waitFor('cloud_attached');

    mac.send({ type: 'cloud_log_append', entries: [bound, { ...bound, sig: 'bad' }] });
    const ack = await mac.waitFor('cloud_log_ack');
    expect(ack.accepted).toEqual([bound.id]);
    expect(ack.committed).toBe(true);
    expect((await host.waitFor('cloud_log_added')).entries).toEqual([bound]);

    // A second device holding a copy of the secret cannot claim the host.
    const thief = generateSigningKeyPair();
    const claim = signOwnerBound({ ownerSecretKey: thief.secretKey, ownerSecret, host: identity.publicKey, counter: 1, time: 2 });
    mac.send({ type: 'cloud_log_append', entries: [claim] });
    const refused = await mac.waitFor('cloud_log_ack');
    expect(refused.refused).toEqual([{ id: claim.id, reason: 'claimed by another device' }]);

    // An entry for another host is refused; a repeat is idempotent.
    const foreign = signOwnerBound({ ownerSecretKey: owner.secretKey, ownerSecret, host: generateSigningKeyPair().publicKey, counter: 2, time: 3 });
    mac.send({ type: 'cloud_log_append', entries: [foreign, bound] });
    const mixed = await mac.waitFor('cloud_log_ack');
    expect(mixed.accepted).toEqual([bound.id]);
    expect(mixed.committed).toBe(false);

    host.send({ type: 'cloud_log_fetch' });
    expect((await host.waitFor('cloud_log')).entries).toEqual([bound]);
    expect((await listRemoteCloudHosts({ accountToken: macToken, origin }))[0]?.ownerBound).toBe(true);

    // After the commit, the host cannot swap in another identity key.
    host.close();
    const swapped = await open();
    swapped.send({ type: 'host_register', kind: 'cloud', deviceId, deviceLabel: 'x', hostSecret: 'h'.repeat(40), identityKey: generateSigningKeyPair().publicKey });
    expect((await swapped.waitFor('error')).message).toMatch(/bound to another identity key/);
  });

  it('stores only entries from the owner or an enrolled client (check 24, relay half)', async () => {
    const { deviceId, identity } = await enrolledHost();
    const owner = generateSigningKeyPair();
    const phone = generateSigningKeyPair();
    const bound = signOwnerBound({ ownerSecretKey: owner.secretKey, ownerSecret: generateOwnerSecret(), host: identity.publicKey, counter: 1, time: 1 });
    const revoke = signLogEntry(phone.secretKey, { host: identity.publicKey, counter: 1, kind: 'revoke-secret', target: { secret: 'K', version: 1 }, time: 2 });
    const add = signLogEntry(owner.secretKey, { host: identity.publicKey, counter: 2, kind: 'add-client', target: { client: phone.publicKey, label: 'P' }, time: 3 });
    const mac = await open();
    mac.send({ type: 'cloud_attach', deviceId, accountToken: macToken });
    await mac.waitFor('cloud_attached');
    // Before the owner exists, and before the phone is added, nothing else is stored.
    mac.send({ type: 'cloud_log_append', entries: [revoke] });
    expect((await mac.waitFor('cloud_log_ack')).refused).toEqual([{ id: revoke.id, reason: 'no owner' }]);
    mac.send({ type: 'cloud_log_append', entries: [bound, revoke, add] });
    expect((await mac.waitFor('cloud_log_ack')).refused).toEqual([{ id: revoke.id, reason: 'not enrolled' }]);
    // The client retries from its outbox once the add-client is there.
    mac.send({ type: 'cloud_log_append', entries: [revoke] });
    expect((await mac.waitFor('cloud_log_ack')).accepted).toEqual([revoke.id]);
  });

  it('keeps the longer host ledger copy', async () => {
    const { host } = await enrolledHost();
    const ledger = (seq: number, head: string) => JSON.stringify({ v: 1, seq, head, entries: [] });
    host.send({ type: 'cloud_ledger_put', ledger: ledger(5, 'a') });
    expect((await host.waitFor('cloud_ledger_ack')).result).toBe('stored');
    host.send({ type: 'cloud_ledger_put', ledger: ledger(3, 'b') });
    expect((await host.waitFor('cloud_ledger_ack')).result).toBe('kept');
    host.send({ type: 'cloud_ledger_put', ledger: ledger(5, 'c') });
    expect((await host.waitFor('cloud_ledger_ack')).result).toBe('kept');
    host.send({ type: 'cloud_log_fetch' });
    expect((await host.waitFor('cloud_log')).ledger).toBe(ledger(5, 'a'));
  });

  it('forgets the cloud host on a valid lock, without the host (check 10, relay half) (check 11, relay half)', async () => {
    const { host, deviceId, identity, hostSecret } = await enrolledHost();
    const owner = generateSigningKeyPair();
    const bound = signOwnerBound({ ownerSecretKey: owner.secretKey, ownerSecret: generateOwnerSecret(), host: identity.publicKey, counter: 1, time: 1 });
    const stranger = generateSigningKeyPair();
    const fakeLock = signLogEntry(stranger.secretKey, { host: identity.publicKey, counter: 1, kind: 'lock', target: {}, time: 2 });
    const lock = signLogEntry(owner.secretKey, { host: identity.publicKey, counter: 2, kind: 'lock', target: {}, time: 3 });
    const phone = await open();
    phone.send({ type: 'cloud_list', accountToken: macToken });
    expect((await phone.waitFor('cloud_hosts')).hosts).toHaveLength(1);
    phone.send({ type: 'cloud_attach', deviceId, accountToken: macToken });
    await phone.waitFor('cloud_attached');
    phone.send({ type: 'cloud_log_append', entries: [bound, fakeLock] });
    expect((await phone.waitFor('cloud_log_ack')).refused).toEqual([{ id: fakeLock.id, reason: 'not enrolled' }]);
    phone.send({ type: 'cloud_forget', lockId: fakeLock.id });
    expect((await phone.waitFor('error')).message).toBe('lock entry not found');

    phone.send({ type: 'cloud_log_append', entries: [lock] });
    await phone.waitFor('cloud_log_ack');
    const started = Date.now();
    phone.send({ type: 'cloud_forget', lockId: lock.id });
    expect((await phone.waitFor('cloud_forgotten')).deviceId).toBe(deviceId);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(await host.closed).toBe(4003);

    const lister = await open();
    lister.send({ type: 'cloud_list', accountToken: macToken });
    expect((await lister.waitFor('cloud_hosts')).hosts).toEqual([]);
    const back = await open();
    back.send({ type: 'host_register', kind: 'cloud', deviceId, deviceLabel: 'x', hostSecret, identityKey: identity.publicKey });
    expect((await back.waitFor('error')).message).toMatch(/not enrolled/);
  });

  it('destroy forgets the host over HTTP', async () => {
    const { deviceId, host } = await enrolledHost();
    await expect(forgetRemoteCloudHost({ accountToken: 'nope', origin, deviceId })).rejects.toThrow('sign in required');
    await forgetRemoteCloudHost({ accountToken: macToken, origin, deviceId });
    expect(await host.closed).toBe(4003);
    expect(await listRemoteCloudHosts({ accountToken: macToken, origin })).toEqual([]);
    // A new deploy may enroll again.
    await expect(enrollRemoteCloudHost({ accountToken: macToken, origin, label: 'again' })).resolves.toHaveProperty('enrollToken');
  });

  it('a client cannot reach the host before attaching (check 18, relay half)', async () => {
    const s = await open();
    s.send({ type: 'cloud_frame', frame: 'x' });
    expect((await s.waitFor('error')).message).toBe('attach to the cloud host first');
    s.send({ type: 'cloud_attach', deviceId: 'cloud-nope', accountToken: macToken });
    expect((await s.waitFor('error')).message).toBe('cloud host not found');
  });
});
