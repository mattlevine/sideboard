import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bootstrapKeyPair, generateOwnerSecret, generateSigningKeyPair } from '../cloud/keys.js';
import { signLogEntry, signOwnerBound, type LogEntry } from '../cloud/revocation-log.js';
import { REMOTE_RELAY_PATH } from '../remote/protocol.js';
import { RelayAccountStore } from './accounts.js';
import { enrollRemoteCloudHost } from './cloud-http.js';
import { connect, type Sock } from './cloud-test-socket.js';
import { startRelayServer, type RelayServerHandle } from './server.js';

/**
 * The relay's bounds on one device or one socket (S1a review of #593): a
 * removed (stolen) phone cannot keep later revocations out of the log, one
 * non-owner device has its own share, the per-socket limiter and the sweep
 * work, and one client cannot push its host's send queue to the cut-off.
 * Real relay server, real sockets.
 */
describe('relay bounds per device and per socket', () => {
  let dir: string;
  let handle: RelayServerHandle;
  let accounts: RelayAccountStore;
  let origin: string;
  let wsUrl: string;
  let macToken: string;
  const sockets: Sock[] = [];
  const open = async () => {
    const s = await connect(wsUrl);
    sockets.push(s);
    return s;
  };

  afterEach(async () => {
    for (const s of sockets.splice(0)) s.close();
    accounts?.close();
    await handle?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function start(opts: Parameters<typeof startRelayServer>[0] extends infer O ? Partial<O> : never = {}) {
    dir = mkdtempSync(join(tmpdir(), 'relay-limits-'));
    const path = join(dir, 'accounts.sqlite');
    handle = await startRelayServer({ skipSocketMode: true, port: 0, host: '127.0.0.1', accountsPath: path, onLog: () => {}, ...opts });
    accounts = new RelayAccountStore(path);
    macToken = accounts.signIn({ issuer: 'https://github.com', subject: '1', email: 'a@example.com', emailVerified: true }).credential;
    origin = `http://127.0.0.1:${handle.port}`;
    wsUrl = `ws://127.0.0.1:${handle.port}${REMOTE_RELAY_PATH}`;
  }

  /** An approved host with an enrolled phone; the Mac is attached. */
  async function approved() {
    const ownerSecret = generateOwnerSecret();
    const identity = generateSigningKeyPair();
    const enrollment = await enrollRemoteCloudHost({ accountToken: macToken, origin, label: 'c', bootstrapKey: bootstrapKeyPair(ownerSecret).publicKey });
    const host = await open();
    host.send({ type: 'host_register', kind: 'cloud', deviceId: enrollment.deviceId, deviceLabel: 'c', hostSecret: 'h'.repeat(40), identityKey: identity.publicKey, enrollToken: enrollment.enrollToken });
    await host.waitFor('registered');
    const mac = await open();
    mac.send({ type: 'cloud_attach', deviceId: enrollment.deviceId, accountToken: macToken });
    await mac.waitFor('cloud_attached');
    const owner = generateSigningKeyPair();
    const phone = generateSigningKeyPair();
    const h = identity.publicKey;
    let ownerCounter = 2;
    const ownerSigns = (kind: string, target: Record<string, unknown>) => signLogEntry(owner.secretKey, { host: h, counter: ++ownerCounter, kind, target, time: ownerCounter });
    const bound = signOwnerBound({ ownerSecretKey: owner.secretKey, ownerSecret, host: h, counter: 1, time: 1 });
    const add = signLogEntry(owner.secretKey, { host: h, counter: 2, kind: 'add-client', target: { client: phone.publicKey, label: 'Phone' }, time: 2 });
    const append = async (entries: LogEntry[]) => {
      mac.send({ type: 'cloud_log_append', entries });
      return (await mac.waitFor('cloud_log_ack')) as { accepted: string[]; refused: { id: string; reason: string }[] };
    };
    expect((await append([bound, add])).accepted).toHaveLength(2);
    const phoneEntries = (n: number, from = 1) =>
      Array.from({ length: n }, (_, i) => signLogEntry(phone.secretKey, { host: h, counter: from + i, kind: 'pause-assistants', target: { n: from + i }, time: from + i }));
    return { host, mac, owner, phone, ownerSigns, append, phoneEntries, deviceId: enrollment.deviceId };
  }

  it('lets the owner revoke again after removing a stolen phone that filled the log (blocker 2)', async () => {
    await start({ cloudLimits: { maxEntries: 40, maxPerDevice: 1000 } });
    const { append, ownerSigns, phone, phoneEntries } = await approved();
    // The stolen phone, still enrolled, fills the general pool (owner's add-client holds one slot).
    const flood = await append(phoneEntries(60));
    expect(flood.accepted).toHaveLength(39);
    expect(flood.refused.every((r) => r.reason === 'log is full')).toBe(true);
    expect((await append([ownerSigns('revoke-secret', { secret: 'K', version: 1 })])).refused[0]?.reason).toBe('log is full');
    // The owner removes it, keeping none of its entries: they stop counting.
    expect((await append([ownerSigns('remove-client', { client: phone.publicKey, upTo: 0, ids: [] })])).accepted).toHaveLength(1);
    for (const [kind, target] of [
      ['revoke-secret', { secret: 'K', version: 1 }],
      ['revoke-connector', { grantId: 'claude-ai-1' }],
      ['add-client', { client: generateSigningKeyPair().publicKey, label: 'New phone' }],
    ] as const) {
      expect((await append([ownerSigns(kind, target)])).accepted).toHaveLength(1);
    }
    // The removed phone gets nothing back in.
    expect((await append(phoneEntries(3, 100))).refused.map((r) => r.reason)).toEqual(['device removed', 'device removed', 'device removed']);
  });

  it('gives a device other than the owner its own share of the log (blocker 2)', async () => {
    await start({ cloudLimits: { maxEntries: 100, maxPerDevice: 20 } });
    const { append, ownerSigns, phoneEntries } = await approved();
    const flood = await append(phoneEntries(30));
    expect(flood.accepted).toHaveLength(20);
    expect(flood.refused.every((r) => r.reason === 'this device’s share of the log is full')).toBe(true);
    expect((await append([ownerSigns('revoke-secret', { secret: 'K', version: 1 })])).accepted).toHaveLength(1);
  });

  it('limits a client socket to 30 costly requests per 10 s, and a registered host to 300 (review of #594, nit 8)', async () => {
    await start();
    const { host, deviceId } = await approved();
    const client = await open();
    for (let i = 0; i < 31; i++) client.send({ type: 'cloud_list', accountToken: macToken });
    for (let i = 0; i < 30; i++) await client.waitFor('cloud_hosts');
    expect((await client.waitFor('error')).message).toBe('too many cloud requests; slow down');
    // A host gets ten times a client's budget, not an exemption: a compromised host cannot flood the store.
    // Its host_register already counted in this window.
    for (let i = 0; i < 300; i++) host.send({ type: 'cloud_log_fetch' });
    expect((await host.waitFor('error')).message).toBe('too many cloud requests; slow down');
    for (let i = 0; i < 300 && host.seen('cloud_log').length < 299; i++) await new Promise((r) => setTimeout(r, 10));
    expect(host.seen('cloud_log')).toHaveLength(299);
    expect(host.seen('error')).toHaveLength(1);
    expect(deviceId).toBeTruthy();
  });

  it('drops an idle attachment whose credential was revoked, and a host whose device is gone, on the sweep', async () => {
    await start({ cloudHubTimings: { sweepMs: 100 } });
    const { host, mac } = await approved();
    // Nothing else happens on these sockets: only the sweep can notice.
    accounts.logout(macToken);
    expect((await mac.waitFor('cloud_closed', 2000)).reason).toBe('sign in required');
    // The account (and its cloud rows) goes outside the hub, as an admin revocation does.
    const accountId = accounts.signIn({ issuer: 'https://github.com', subject: '1', email: 'a@example.com', emailVerified: true }).accountId;
    accounts.revokeAccount(accountId);
    expect((await host.waitFor('error', 2000)).message).toBe('This cloud host was removed from the account.');
  });

  it('refuses a client’s frames past its byte budget, and keeps the host connected', async () => {
    await start();
    const { host, mac } = await approved();
    const frame = 'f'.repeat(3 * 1024 * 1024);
    for (let i = 0; i < 6; i++) mac.send({ type: 'cloud_frame', frame });
    expect((await mac.waitFor('error', 5000)).message).toBe('cloud host is busy; slow down');
    for (let i = 0; i < 5; i++) await host.waitFor('cloud_frame', 5000);
    const check = await open();
    check.send({ type: 'cloud_list', accountToken: macToken });
    expect(((await check.waitFor('cloud_hosts')).hosts as { online: boolean }[])[0]?.online).toBe(true);
  });

  it('holds back a client’s frames while its host is not reading, before the relay’s cut-off would drop the host', async () => {
    await start({ cloudHubTimings: { frameBytesPerWindow: 1024 * 1024 * 1024, hostQueueLimit: 2 * 1024 * 1024 } });
    const { host, mac } = await approved();
    host.pause();
    const frame = 'g'.repeat(1024 * 1024);
    let refused = false;
    for (let i = 0; i < 64 && !refused; i++) {
      mac.send({ type: 'cloud_frame', frame });
      await new Promise((r) => setTimeout(r, 20));
      refused = mac.seen('error').some((e) => e.message === 'cloud host is busy; slow down');
    }
    expect(refused).toBe(true);
    host.resume();
    // The host was never cut off: it is still online and still receives frames.
    await host.waitFor('cloud_frame', 5000);
    const check = await open();
    check.send({ type: 'cloud_list', accountToken: macToken });
    expect(((await check.waitFor('cloud_hosts')).hosts as { online: boolean }[])[0]?.online).toBe(true);
  }, 20_000);
});
