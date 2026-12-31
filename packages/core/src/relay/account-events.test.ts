/** What the relay records about an account, and what its phones are told when a cloud host leaves. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapKeyPair, generateOwnerSecret, generateSigningKeyPair } from '../cloud/keys.js';
import { signLogEntry, signOwnerBound } from '../cloud/revocation-log.js';
import { REMOTE_RELAY_PATH } from '../remote/protocol.js';
import { EXPO_PUSH_URL, type CloudPushMessage } from '../remote/push.js';
import { ACCOUNT_EVENT_KEEP_MS, ACCOUNT_EVENTS_PER_DAY, AccountEvents } from './account-events.js';
import { RelayAccountStore } from './accounts.js';
import { enrollRemoteCloudHost, forgetRemoteCloudHost } from './cloud-http.js';
import { openDatabase } from './cloud-store-db.js';
import { connect, type Sock } from './cloud-test-socket.js';
import { startRelayServer, type RelayServerHandle, type RelayServerOptions } from './server.js';

const REMOVED = 'A cloud host was removed from your account';
const LOCKED = 'Your cloud was locked and has stopped sending alerts';
const PHONE = 'ExponentPushToken[mac-paired-phone]';
const GITHUB = 'https://github.com';
const CURSOR = 'https://api.cursor.com/v1/origin';
const EMAIL = 'person@example.com';

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'account-events-'));
  path = join(dir, 'accounts.sqlite');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function rows(db: DatabaseSync) {
  return db.prepare('SELECT * FROM account_events ORDER BY rowid').all() as Record<string, string>[];
}

describe('the account event record', () => {
  let now: number;
  let lines: string[];
  let db: DatabaseSync;
  const open = (opts: { store?: boolean; ips?: boolean } = {}) =>
    new AccountEvents({ filePath: path, onLog: (line) => lines.push(line), now: () => now, ...opts });

  beforeEach(() => {
    now = 1_000_000;
    lines = [];
    db = openDatabase(path);
  });
  afterEach(() => db.close());

  it('logs one line of ids, and keeps no row and no address unless turned on', () => {
    const events = open();
    events.from('203.0.113.7', () => events.record('sign_in', { accountId: 'acct-1', provider: GITHUB }));
    expect(lines).toEqual([`account event: sign_in account=acct-1 provider=${GITHUB}`]);
    expect(rows(db)).toEqual([]);
    events.close();
  });

  it('keeps the row, and the address, only with each setting on', () => {
    const stored = open({ store: true });
    stored.from('203.0.113.7', () => stored.record('mac_registered', { accountId: 'a', deviceId: 'mac-1' }));
    stored.close();
    const addressed = open({ store: true, ips: true });
    addressed.from('2001:db8::7', () => addressed.record('phone_paired', { accountId: 'a', deviceId: 'mac-1' }));
    addressed.close();
    expect(rows(db).map((row) => [row.event, row.ip])).toEqual([
      ['mac_registered', ''],
      ['phone_paired', '2001:db8::7'],
    ]);
    expect(lines.at(-1)).toBe('account event: phone_paired account=a device=mac-1 ip=2001:db8::7');
  });

  it('writes nothing that is not an id', () => {
    const events = open({ store: true });
    events.record('mac_registered', { accountId: 'a', deviceId: `${EMAIL}\nforged line` });
    expect(lines).toEqual(['account event: mac_registered account=a device=invalid']);
    expect(rows(db)[0]!.device_id).toBe('invalid');
    events.close();
  });

  it('drops rows after 30 days, even once storing is off again', () => {
    const events = open({ store: true });
    events.record('sign_in', { accountId: 'a' });
    events.close();
    now += ACCOUNT_EVENT_KEEP_MS - 1;
    open().close();
    expect(rows(db)).toHaveLength(1);
    now += 1;
    open().close();
    expect(rows(db)).toEqual([]);
  });

  it('bounds what one account can add in a day', () => {
    const events = open({ store: true });
    for (let i = 0; i < ACCOUNT_EVENTS_PER_DAY + 5; i++) events.record('phone_paired', { accountId: 'a' });
    events.record('phone_paired', { accountId: 'b' });
    expect(rows(db)).toHaveLength(ACCOUNT_EVENTS_PER_DAY + 1);
    events.close();
  });

  it('records sign-ins, new credentials and a second provider', () => {
    const seen: unknown[] = [];
    const store = new RelayAccountStore(path, { onEvent: (event, ids) => seen.push([event, ids]) });
    const identity = { issuer: GITHUB, subject: '1', email: EMAIL, emailVerified: true };
    const { accountId } = store.signIn(identity);
    store.signIn(identity);
    store.signIn({ ...identity, issuer: CURSOR, subject: 'user_1' });
    expect(seen).toEqual([
      ['sign_in', { accountId, provider: GITHUB }],
      ['credential_created', { accountId }],
      ['sign_in', { accountId, provider: GITHUB }],
      ['credential_created', { accountId }],
      ['sign_in', { accountId, provider: CURSOR }],
      ['credential_created', { accountId }],
      ['provider_attached', { accountId, provider: CURSOR }],
    ]);
    store.close();
  });

  it('records a provider as attached only when the account did not have it', () => {
    const attached: (string | undefined)[] = [];
    const store = new RelayAccountStore(path, { onEvent: (event, ids) => event === 'provider_attached' && attached.push(ids.provider) });
    const who = (issuer: string, subject: string) => ({ issuer, subject, email: EMAIL, emailVerified: true });
    const { accountId } = store.signIn(who(GITHUB, '1'));
    store.signIn(who(GITHUB, '2')); // the same verified email
    store.signIn({ ...who(GITHUB, '3'), email: null }, accountId); // linked while signed in
    expect(attached).toEqual([]);
    store.signIn(who('https://us.auth.entire.io', 'u'));
    store.signIn(who('https://eu.auth.entire.io', 'u'));
    expect(attached).toEqual(['https://us.auth.entire.io']);
    store.close();
  });
});

describe('a relay with cloud hosts', () => {
  let handle: RelayServerHandle;
  let accounts: RelayAccountStore;
  let db: DatabaseSync;
  let lines: string[];
  let pushed: CloudPushMessage[];
  /** Added to the relay's clock. */
  let ahead: number;
  /** What Expo answers: a status, and a message for a rejected push. */
  let expo: { status: number; rejects?: string };
  let macToken: string;
  let accountId: string;
  let origin: string;
  let wsUrl: string;
  const sockets: Sock[] = [];

  async function start(opts: Partial<RelayServerOptions> = {}) {
    handle = await startRelayServer({
      skipSocketMode: true,
      port: 0,
      host: '127.0.0.1',
      accountsPath: path,
      onLog: (line) => lines.push(line),
      events: { store: true, ips: true },
      cloudClock: () => Date.now() + ahead,
      cloudDeadman: { sweepMs: 20 },
      fetchImpl: (async (url: string, init: RequestInit) => {
        if (String(url) === EXPO_PUSH_URL && expo.status === 200) pushed.push(...(JSON.parse(String(init.body)) as CloudPushMessage[]));
        const data = expo.rejects ? [{ status: 'error', message: expo.rejects }] : [];
        return new Response(JSON.stringify({ data }), { status: expo.status });
      }) as typeof fetch,
      ...opts,
    });
    origin = `http://127.0.0.1:${handle.port}`;
    wsUrl = `ws://127.0.0.1:${handle.port}${REMOTE_RELAY_PATH}`;
  }

  const open = async () => {
    const socket = await connect(wsUrl);
    sockets.push(socket);
    return socket;
  };

  beforeEach(async () => {
    lines = [];
    pushed = [];
    ahead = 0;
    expo = { status: 200 };
    await start();
    accounts = new RelayAccountStore(path);
    ({ credential: macToken, accountId } = accounts.signIn({ issuer: GITHUB, subject: '1', email: EMAIL, emailVerified: true }));
    db = openDatabase(path);
  });
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    db.close();
    accounts.close();
    await handle.close();
  });

  /** A Mac, and a phone paired with it that asked for its alerts. */
  async function pairedPhone() {
    const mac = await open();
    mac.send({ type: 'host_register', deviceId: 'mac-1', deviceLabel: 'Person’s Mac', hostSecret: 's'.repeat(40), accountToken: macToken });
    await mac.waitFor('registered');
    mac.send({ type: 'host_pair' });
    const { code } = await mac.waitFor('pairing_code');
    const phone = await open();
    phone.send({ type: 'pair', code });
    const { sessionToken } = await phone.waitFor('paired');
    phone.send({ type: 'push_register', token: PHONE, sessionTokens: [sessionToken] });
    phone.send({ type: 'ping' });
    await phone.waitFor('pong');
    return { mac, phone, sessionToken: String(sessionToken) };
  }

  async function cloudHost() {
    const identity = generateSigningKeyPair();
    const ownerSecret = generateOwnerSecret();
    const enrollment = await enrollRemoteCloudHost({ accountToken: macToken, origin, label: 'Person’s cloud', bootstrapKey: bootstrapKeyPair(ownerSecret).publicKey });
    const host = await open();
    host.send({ type: 'host_register', kind: 'cloud', deviceId: enrollment.deviceId, deviceLabel: 'x', hostSecret: 'h'.repeat(40), identityKey: identity.publicKey, enrollToken: enrollment.enrollToken });
    await host.waitFor('registered');
    return { host, identity, ownerSecret, deviceId: enrollment.deviceId, enrollToken: enrollment.enrollToken };
  }

  const removals = () => pushed.filter((message) => message.body === REMOVED);

  it('records each event with ids alone', async () => {
    const { sessionToken } = await pairedPhone();
    const { deviceId, enrollToken } = await cloudHost();
    await forgetRemoteCloudHost({ accountToken: macToken, origin, deviceId });
    expect(rows(db).map((row) => [row.event, row.account_id, row.device_id, row.reason])).toEqual([
      ['mac_registered', accountId, 'mac-1', ''],
      ['phone_paired', accountId, 'mac-1', ''],
      ['cloud_enrolled', accountId, deviceId, ''],
      ['cloud_forgotten', accountId, deviceId, 'account'],
    ]);
    expect(rows(db).every((row) => row.ip === '127.0.0.1')).toBe(true);
    const written = JSON.stringify(rows(db)) + lines.join('\n');
    for (const secret of [macToken, sessionToken, enrollToken, PHONE, EMAIL, 'Person’s', 's'.repeat(40), 'h'.repeat(40)]) {
      expect(written).not.toContain(secret);
    }
  });

  it('tells the account’s phones when a signed-in Mac removes a cloud host, once', async () => {
    await pairedPhone();
    const { deviceId } = await cloudHost();
    await forgetRemoteCloudHost({ accountToken: macToken, origin, deviceId });
    expect(removals()).toMatchObject([{ to: PHONE, title: 'Sideboard', data: { kind: 'needs_you' } }]);
    await expect(forgetRemoteCloudHost({ accountToken: macToken, origin, deviceId })).rejects.toThrow('cloud host not found');
    expect(removals()).toHaveLength(1);
  });

  /** A cloud host whose owner then signs a Lock, sent by a device or by the host itself. */
  async function lockedHost(from: 'a device' | 'the host') {
    const { host, identity, ownerSecret, deviceId } = await cloudHost();
    const owner = generateSigningKeyPair();
    const bound = signOwnerBound({ ownerSecretKey: owner.secretKey, ownerSecret, host: identity.publicKey, counter: 1, time: 1 });
    const lock = signLogEntry(owner.secretKey, { host: identity.publicKey, counter: 2, kind: 'lock', target: {}, time: 2 });
    const mac = await open();
    mac.send({ type: 'cloud_attach', deviceId, accountToken: macToken });
    await mac.waitFor('cloud_attached');
    const sender = from === 'the host' ? host : mac;
    sender.send({ type: 'cloud_log_append', entries: [bound, lock] });
    await sender.waitFor('cloud_log_ack');
    return { mac, lock, deviceId };
  }

  /** Past the Lock notice's wait, and a few of the relay's sweeps. */
  const minutesLater = async (minutes: number) => {
    ahead += minutes * 60_000;
    await new Promise((resolve) => setTimeout(resolve, 100));
  };

  it('tells them when Lock removes it, and only that', async () => {
    await pairedPhone();
    const { mac, lock, deviceId } = await lockedHost('a device');
    mac.send({ type: 'cloud_forget', lockId: lock.id });
    await mac.waitFor('cloud_forgotten');
    await minutesLater(3);
    expect(pushed.map((message) => [message.to, message.body])).toEqual([[PHONE, REMOVED]]);
    expect(rows(db).at(-1)).toMatchObject({ event: 'cloud_forgotten', reason: 'lock', device_id: deviceId });
  });

  it.each(['a device', 'the host'] as const)('tells them of a Lock from %s when no forget follows', async (from) => {
    await pairedPhone();
    const { deviceId } = await lockedHost(from);
    expect(pushed).toEqual([]);
    await minutesLater(3);
    expect(pushed.map((message) => [message.to, message.body])).toEqual([[PHONE, LOCKED]]);
    expect(rows(db).at(-1)).toMatchObject({ event: 'cloud_locked', device_id: deviceId });
  });

  const queued = () => db.prepare('SELECT account_id FROM cloud_notices').all();

  it('drops a deleted account’s queued notices, and the tokens in them', async () => {
    await pairedPhone();
    const { deviceId } = await cloudHost();
    expo = { status: 503 };
    await forgetRemoteCloudHost({ accountToken: macToken, origin, deviceId });
    expect(queued()).toEqual([{ account_id: accountId }]);
    accounts.revokeAccount(accountId);
    expect(queued()).toEqual([]);
    expo = { status: 200 };
    await minutesLater(3);
    expect(pushed).toEqual([]);
  });

  it('records and sends nothing when the sweep drops a deleted account’s connected host', async () => {
    await handle.close();
    await start({ cloudHubTimings: { sweepMs: 20 } });
    await pairedPhone();
    const { host } = await cloudHost();
    lines.length = 0;
    accounts.revokeAccount(accountId);
    expect(await host.closed).toBe(4003);
    expect(lines.filter((line) => line.startsWith('account event:'))).toEqual([]);
    expect(rows(db)).toEqual([]);
    expect(pushed).toEqual([]);
  });

  it('keeps Expo’s words, which can name a phone, out of the log for a Mac’s push too', async () => {
    const { mac, phone } = await pairedPhone();
    phone.close();
    await mac.waitFor('phone_left');
    expo = { status: 200, rejects: `"${PHONE}" is not a registered push notification recipient` };
    mac.send({ type: 'push_notify', chatId: 'chat-00001', kind: 'needs_you' });
    await minutesLater(0);
    expect(lines).toContain('push: rejected by Expo');
    expect(lines.join('\n')).not.toContain(PHONE);
  });

  it('records a host ending its watch, and says nothing to phones when it was on time', async () => {
    await pairedPhone();
    const { host, deviceId } = await cloudHost();
    host.send({ type: 'cloud_deadline', within: null }); // nothing was watched: nothing to record
    host.send({ type: 'cloud_deadline', within: 15 * 60_000 });
    host.send({ type: 'cloud_deadline', within: null });
    host.send({ type: 'cloud_deadline', within: null });
    host.send({ type: 'cloud_log_fetch' });
    await host.waitFor('cloud_log');
    expect(rows(db).filter((row) => row.event.startsWith('cloud_watch'))).toMatchObject([{ event: 'cloud_watch_cleared', device_id: deviceId, reason: 'host' }]);
    expect(pushed).toEqual([]);
  });

  it('takes no relay push kind from a host', async () => {
    const { host } = await cloudHost();
    host.send({ type: 'cloud_push', kind: 'removed', id: 'a'.repeat(22) });
    expect((await host.waitFor('error')).message).toBe('invalid cloud message');
  });

  it('reports the build on /health only when the deploy gave one', async () => {
    const health = async () => (await (await fetch(`${origin}/health`)).json()) as { build?: string };
    expect(await health()).not.toHaveProperty('build');
    await handle.close();
    await start({ build: '759a6852f0c1' });
    expect((await health()).build).toBe('759a6852f0c1');
  });
});
