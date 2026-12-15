import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapKeyPair, generateOwnerSecret, generateSigningKeyPair } from '../cloud/keys.js';
import { signLogEntry, signOwnerBound } from '../cloud/revocation-log.js';
import { REMOTE_RELAY_PATH } from '../remote/protocol.js';
import { RelayAccountStore } from './accounts.js';
import { enrollRemoteCloudHost, relayCloudFeatures } from './cloud-http.js';
import { RELAY_FEATURE_LOG_KINDS_OPEN } from './cloud-protocol.js';
import { RelayCloudStore } from './cloud-store.js';
import { CLOUD_TOMBSTONE_TTL_MS } from './cloud-tombstones.js';
import { connect, type Sock } from './cloud-test-socket.js';
import { startRelayServer, type RelayServerHandle } from './server.js';

/**
 * §19.1 R7 (#598): forgetting a cloud host keeps its log and ledger copies as
 * a 30-day tombstone, with the account id and the owner key. The read request
 * (`cloud_evidence`) waits for R7's frozen format, so the relay has no read
 * path yet. Real relay server, real sockets, an injected clock.
 */
const PARTIAL = 'partial: the cloud_evidence read waits for R7’s frozen request format';

describe('relay evidence survives forgetting: tombstone storage (R7)', () => {
  let dir: string;
  let path: string;
  let handle: RelayServerHandle;
  let accounts: RelayAccountStore;
  let origin: string;
  let wsUrl: string;
  let macToken: string;
  let accountId: string;
  let clock: number;
  let logLines: string[];
  const sockets: Sock[] = [];
  const open = async () => {
    const s = await connect(wsUrl);
    sockets.push(s);
    return s;
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'relay-evidence-'));
    path = join(dir, 'accounts.sqlite');
    clock = Date.UTC(2026, 11, 14);
    logLines = [];
    handle = await startRelayServer({
      skipSocketMode: true,
      port: 0,
      host: '127.0.0.1',
      accountsPath: path,
      onLog: (line) => logLines.push(line),
      cloudClock: () => clock,
    });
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

  /** An approved host with an enrolled phone, a revocation and a ledger; then Lock forgets it. */
  async function lockedHost(opts: { forget?: boolean } = {}) {
    const ownerSecret = generateOwnerSecret();
    const identity = generateSigningKeyPair();
    const enrollment = await enrollRemoteCloudHost({ accountToken: macToken, origin, label: 'c', bootstrapKey: bootstrapKeyPair(ownerSecret).publicKey });
    const deviceId = enrollment.deviceId;
    const host = await open();
    host.send({ type: 'host_register', kind: 'cloud', deviceId, deviceLabel: 'c', hostSecret: 'h'.repeat(40), identityKey: identity.publicKey, enrollToken: enrollment.enrollToken });
    await host.waitFor('registered');
    const mac = await open();
    mac.send({ type: 'cloud_attach', deviceId, accountToken: macToken });
    await mac.waitFor('cloud_attached');
    const owner = generateSigningKeyPair();
    const phone = generateSigningKeyPair();
    const h = identity.publicKey;
    const entries = [
      signOwnerBound({ ownerSecretKey: owner.secretKey, ownerSecret, host: h, counter: 1, time: 1 }),
      signLogEntry(owner.secretKey, { host: h, counter: 2, kind: 'add-client', target: { client: phone.publicKey, label: 'Phone' }, time: 2 }),
      signLogEntry(phone.secretKey, { host: h, counter: 1, kind: 'revoke-secret', target: { secret: 'S1', version: 1 }, time: 3 }),
    ];
    const lock = signLogEntry(owner.secretKey, { host: h, counter: 3, kind: 'lock', target: {}, time: 4 });
    mac.send({ type: 'cloud_log_append', entries: [...entries, lock] });
    expect((await mac.waitFor('cloud_log_ack')).accepted).toHaveLength(4);
    const ledger = JSON.stringify({ v: 1, seq: 2, head: 'ledger-head-secret', entries: [{ seq: 1, kind: 'applied', data: { ids: lock.id } }] });
    host.send({ type: 'cloud_ledger_put', ledger });
    expect((await host.waitFor('cloud_ledger_ack')).result).toBe('stored');
    if (opts.forget !== false) {
      mac.send({ type: 'cloud_forget', lockId: lock.id, deviceId, accountToken: macToken });
      expect((await mac.waitFor('cloud_forgotten')).deviceId).toBe(deviceId);
    }
    const ids = [...entries, lock].map((e) => e.id).sort();
    return { deviceId, identity, owner, phone, ledger, ids, lock, host, mac };
  }

  it(`frees the device and enrollment at once and keeps a tombstone with accountId, ownerKey and enrolledKeys (check 34, ${PARTIAL})`, async () => {
    const { deviceId, owner, phone, identity, ids, ledger } = await lockedHost();
    const store = new RelayCloudStore(path);
    try {
      expect(store.device(deviceId)).toBeNull();
      expect(store.readLog(deviceId)).toEqual([]);
      expect(store.readLedger(deviceId)).toBeNull();
      const t = store.tombstones.get(deviceId, clock)!;
      expect(t).toMatchObject({ deviceId, accountId, hostKey: identity.publicKey, ownerKey: owner.publicKey, ledger, forgottenAt: clock, expiresAt: clock + CLOUD_TOMBSTONE_TTL_MS });
      expect([...t.enrolledKeys].sort()).toEqual([owner.publicKey, phone.publicKey].sort());
      expect(t.log.map((e) => e.id).sort()).toEqual(ids);
    } finally {
      store.close();
    }
    // The account's one cloud host slot is free: the list is empty and a new host enrolls at once.
    const rows = await fetch(`${origin}/remote/cloud`, { headers: { Authorization: `Bearer ${macToken}` } }).then((r) => r.json() as Promise<{ hosts: unknown[] }>);
    expect(rows.hosts).toEqual([]);
    const next = await enrollRemoteCloudHost({ accountToken: macToken, origin, label: 'again', bootstrapKey: bootstrapKeyPair(generateOwnerSecret()).publicKey });
    expect(next.deviceId).not.toBe(deviceId);
  });

  it(`keeps the tombstone unreadable through the relay until the read format is frozen (check 34, ${PARTIAL})`, async () => {
    const { deviceId, owner } = await lockedHost();
    const s = await open();
    s.send({ type: 'cloud_evidence_challenge', deviceId, credential: { accountToken: macToken } });
    expect(await s.waitFor('error')).toMatchObject({ message: 'invalid cloud message' });
    s.send({ type: 'cloud_evidence', deviceId, challenge: 'c'.repeat(43), keyId: owner.publicKey, sig: 's'.repeat(86) });
    expect(await s.waitFor('error')).toMatchObject({ message: 'invalid cloud message' });
    // Nor through attach or the cloud list: the device is gone.
    s.send({ type: 'cloud_attach', deviceId, accountToken: macToken });
    expect(await s.waitFor('error')).toMatchObject({ message: expect.stringContaining('not found') });
  });

  it(`deletes the tombstone after 30 days, and with the account (check 34, ${PARTIAL})`, async () => {
    const { deviceId } = await lockedHost();
    const store = new RelayCloudStore(path);
    try {
      expect(store.tombstones.get(deviceId, clock + CLOUD_TOMBSTONE_TTL_MS - 1)).not.toBeNull();
      expect(store.tombstones.get(deviceId, clock + CLOUD_TOMBSTONE_TTL_MS)).toBeNull();
      // Account deletion takes a tombstone that has not expired yet.
      const second = await lockedHost();
      expect(store.tombstones.get(second.deviceId, clock)).not.toBeNull();
      accounts.revokeAccount(accountId);
      expect(store.tombstones.get(second.deviceId, clock)).toBeNull();
    } finally {
      store.close();
    }
  });

  it('advertises log-kinds-open on /health (check 31, relay half)', async () => {
    expect(RELAY_FEATURE_LOG_KINDS_OPEN).toBe('log-kinds-open');
    expect(await relayCloudFeatures(origin)).toContain('log-kinds-open');
  });
});
