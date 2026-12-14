import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapKeyPair, generateOwnerSecret, generateSigningKeyPair, LINE_PREFIX, signLine, type SigningKeyPair } from '../cloud/keys.js';
import { signLogEntry, signOwnerBound } from '../cloud/revocation-log.js';
import { REMOTE_RELAY_PATH } from '../remote/protocol.js';
import { RelayAccountStore } from './accounts.js';
import { EVIDENCE_ANSWER_MS, EVIDENCE_CHALLENGE_TTL_MS, evidenceSigningBytes } from './cloud-evidence.js';
import { enrollRemoteCloudHost, relayCloudFeatures } from './cloud-http.js';
import { RELAY_FEATURE_LOG_KINDS_OPEN } from './cloud-protocol.js';
import { RelayCloudStore } from './cloud-store.js';
import { CLOUD_TOMBSTONE_TTL_MS } from './cloud-tombstones.js';
import { connect, type Sock } from './cloud-test-socket.js';
import { startRelayServer, type RelayServerHandle } from './server.js';

/**
 * §19.1 R7 (#598): forgetting a cloud host keeps its log and ledger copies as
 * a 30-day tombstone, read back through `cloud_evidence`. Real relay server,
 * real sockets, an injected clock.
 */
describe('relay evidence survives forgetting (R7)', () => {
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
    return { deviceId, identity, owner, phone, ledger, ids, lock };
  }

  /** A phone paired with a Mac on the same account, by its session token. */
  function phoneSession(token = 'phone-session'): { sessionTokens: string[] } {
    accounts.authorizeHost({ accountToken: macToken, deviceId: 'mac-1', deviceLabel: 'M', hostSecret: 's' });
    accounts.savePhoneSession('mac-1', token);
    return { sessionTokens: [token] };
  }

  type ReadOpts = {
    deviceId: string;
    key: SigningKeyPair;
    creds: { accountToken?: string; sessionTokens?: string[] };
    account?: string;
    relayOrigin?: string;
    /** Use this challenge instead of asking for a new one. */
    challenge?: string;
    /** Called between the challenge and the read. */
    between?: () => void;
  };

  async function readEvidence(sock: Sock, o: ReadOpts) {
    let challenge = o.challenge;
    if (!challenge) {
      sock.send({ type: 'cloud_evidence_challenge', deviceId: o.deviceId });
      const issued = await sock.waitFor('cloud_evidence_challenge');
      challenge = issued.challenge as string;
      expect(Buffer.from(challenge, 'base64url')).toHaveLength(32);
      expect(issued.expiresAt).toBe(clock + EVIDENCE_CHALLENGE_TTL_MS);
    }
    o.between?.();
    const keyId = o.key.publicKey;
    const bytes = evidenceSigningBytes({ deviceId: o.deviceId, relayOrigin: o.relayOrigin ?? origin, accountId: o.account ?? accountId, challenge, keyId });
    const sig = signLine(o.key.secretKey, LINE_PREFIX.evidence, bytes);
    const started = performance.now();
    sock.send({ type: 'cloud_evidence', deviceId: o.deviceId, challenge, keyId, sig, ...o.creds });
    const reply = await sock.waitFor('cloud_evidence');
    return { reply, ms: performance.now() - started, challenge };
  }

  it('frees the device and enrollment at once and keeps a tombstone with accountId, ownerKey and enrolledKeys (check 34)', async () => {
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

  it('returns the tombstoned log and ledger to the owner Mac and to an enrolled phone of the same account (check 34)', async () => {
    const { deviceId, owner, phone, ids, ledger } = await lockedHost();
    const mac = await open();
    const byOwner = (await readEvidence(mac, { deviceId, key: owner, creds: { accountToken: macToken } })).reply;
    expect(byOwner).toMatchObject({ type: 'cloud_evidence', deviceId, status: 'tombstoned', ledger, forgottenAt: clock });
    expect((byOwner.log as { id: string }[]).map((e) => e.id).sort()).toEqual(ids);
    // Still there on day 29.
    clock += 29 * 24 * 60 * 60 * 1000;
    const phoneSock = await open();
    const byPhone = (await readEvidence(phoneSock, { deviceId, key: phone, creds: phoneSession() })).reply;
    expect(byPhone).toMatchObject({ status: 'tombstoned', ledger });
    expect((byPhone.log as unknown[]).length).toBe(ids.length);
    // Every read is counted in the relay's log, never with its contents.
    const reads = logLines.filter((l) => l.startsWith('cloud evidence read'));
    expect(reads).toHaveLength(2);
    expect(logLines.join('\n')).not.toContain('ledger-head-secret');
    for (const id of ids) expect(logLines.join('\n')).not.toContain(id);
  });

  it('answers for a live device from its current computed state (check 34)', async () => {
    const { deviceId, owner, phone, ids } = await lockedHost({ forget: false });
    const s = await open();
    const live = (await readEvidence(s, { deviceId, key: phone, creds: { accountToken: macToken } })).reply;
    expect(live).toMatchObject({ deviceId, status: 'live' });
    expect(live.forgottenAt).toBeUndefined();
    expect((live.log as unknown[]).length).toBe(ids.length);
    expect((await readEvidence(s, { deviceId, key: owner, creds: { accountToken: macToken } })).reply.status).toBe('live');
  });

  it('refuses another account’s device even with the owner key, and a key that was never enrolled (check 34)', async () => {
    const { deviceId, owner } = await lockedHost();
    const other = accounts.signIn({ issuer: 'https://github.com', subject: '2', email: 'b@example.com', emailVerified: true });
    const s = await open();
    // The other account names either its own account or the victim's: the device is not theirs to see.
    for (const account of [other.accountId, accountId]) {
      const { reply } = await readEvidence(s, { deviceId, key: owner, creds: { accountToken: other.credential }, account });
      expect(reply).toEqual({ type: 'cloud_evidence', error: 'not-found' });
    }
    // No credential at all.
    expect((await readEvidence(s, { deviceId, key: owner, creds: {} })).reply).toEqual({ type: 'cloud_evidence', error: 'not-found' });
    // Same account, a key nobody enrolled.
    const stranger = generateSigningKeyPair();
    expect((await readEvidence(s, { deviceId, key: stranger, creds: { accountToken: macToken } })).reply).toEqual({ type: 'cloud_evidence', error: 'forbidden' });
  });

  it('refuses a replayed, expired or another connection’s challenge (check 34)', async () => {
    const { deviceId, owner } = await lockedHost();
    const creds = { accountToken: macToken };
    const s = await open();
    const first = await readEvidence(s, { deviceId, key: owner, creds });
    expect(first.reply.status).toBe('tombstoned');
    // Replayed: the challenge was spent.
    expect((await readEvidence(s, { deviceId, key: owner, creds, challenge: first.challenge })).reply).toEqual({ type: 'cloud_evidence', error: 'challenge' });
    // Expired: 60 s passed between the challenge and the read.
    const late = await readEvidence(s, { deviceId, key: owner, creds, between: () => (clock += EVIDENCE_CHALLENGE_TTL_MS + 1) });
    expect(late.reply).toEqual({ type: 'cloud_evidence', error: 'challenge' });
    // Issued to another connection: refused there, and still good on its own.
    const a = await open();
    a.send({ type: 'cloud_evidence_challenge', deviceId });
    const theirs = (await a.waitFor('cloud_evidence_challenge')).challenge as string;
    const b = await open();
    expect((await readEvidence(b, { deviceId, key: owner, creds, challenge: theirs })).reply).toEqual({ type: 'cloud_evidence', error: 'challenge' });
    expect((await readEvidence(a, { deviceId, key: owner, creds, challenge: theirs })).reply.status).toBe('tombstoned');
    // A made-up challenge.
    expect((await readEvidence(b, { deviceId, key: owner, creds, challenge: 'x'.repeat(43) })).reply).toEqual({ type: 'cloud_evidence', error: 'challenge' });
  });

  it('refuses a signature made for another relayOrigin (check 34)', async () => {
    const { deviceId, owner } = await lockedHost();
    const s = await open();
    const other = await readEvidence(s, { deviceId, key: owner, creds: { accountToken: macToken }, relayOrigin: 'https://relay.example.com' });
    expect(other.reply).toEqual({ type: 'cloud_evidence', error: 'forbidden' });
    // The same read, signed for this relay, works.
    expect((await readEvidence(s, { deviceId, key: owner, creds: { accountToken: macToken } })).reply.status).toBe('tombstoned');
  });

  it('times not-found and forbidden alike, and says nothing else (check 34)', async () => {
    const { deviceId, owner } = await lockedHost();
    const other = accounts.signIn({ issuer: 'https://github.com', subject: '2', email: 'b@example.com', emailVerified: true });
    const stranger = generateSigningKeyPair();
    const notFound: number[] = [];
    const forbidden: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      // Fresh sockets keep each case under the per-socket rate limit.
      const n = await readEvidence(await open(), { deviceId, key: owner, creds: { accountToken: other.credential } });
      expect(n.reply).toEqual({ type: 'cloud_evidence', error: 'not-found' });
      notFound.push(n.ms);
      const missing = await readEvidence(await open(), { deviceId: 'cloud-doesnotexist', key: owner, creds: { accountToken: macToken } });
      expect(missing.reply).toEqual({ type: 'cloud_evidence', error: 'not-found' });
      notFound.push(missing.ms);
      const f = await readEvidence(await open(), { deviceId, key: stranger, creds: { accountToken: macToken } });
      expect(f.reply).toEqual({ type: 'cloud_evidence', error: 'forbidden' });
      forbidden.push(f.ms);
    }
    const median = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)]!;
    for (const ms of [...notFound, ...forbidden]) expect(ms).toBeGreaterThanOrEqual(EVIDENCE_ANSWER_MS - 5);
    expect(Math.abs(median(notFound) - median(forbidden))).toBeLessThan(EVIDENCE_ANSWER_MS / 2);
  });

  it('deletes the tombstone after 30 days, and with the account (check 34)', async () => {
    const { deviceId, owner } = await lockedHost();
    clock += CLOUD_TOMBSTONE_TTL_MS;
    const s = await open();
    expect((await readEvidence(s, { deviceId, key: owner, creds: { accountToken: macToken } })).reply).toEqual({ type: 'cloud_evidence', error: 'not-found' });
    const store = new RelayCloudStore(path);
    try {
      expect(store.tombstones.get(deviceId, clock - CLOUD_TOMBSTONE_TTL_MS)).toBeNull();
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
