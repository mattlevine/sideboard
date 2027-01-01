/** What the account's phones are told when something new gets access to it, or a phone stops getting alerts. */
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapKeyPair, generateOwnerSecret, generateSigningKeyPair, LINE_PREFIX, signLine } from '../cloud/keys.js';
import { signLogEntry, signOwnerBound } from '../cloud/revocation-log.js';
import { REMOTE_RELAY_PATH } from '../remote/protocol.js';
import { EXPO_PUSH_URL, type CloudPushMessage } from '../remote/push.js';
import { RelayAccountStore } from './accounts.js';
import { enrollRemoteCloudHost } from './cloud-http.js';
import { cloudPushSigningBytes } from './cloud-protocol.js';
import { openDatabase } from './cloud-store-db.js';
import { connect, type Sock } from './cloud-test-socket.js';
import { startRelayServer, type RelayServerHandle } from './server.js';

const SIGN_IN = 'New sign-in on your account';
const PROVIDER = 'A sign-in method was added to your account';
const MAC_ADDED = 'A Mac was added to your account';
const MAC_REMOVED = 'A Mac was removed from your account';
const PHONE_PAIRED = 'A phone was paired with your account';
const PHONE_OFF = 'A phone stopped getting alerts from your Macs';
const CLOUD_OFF = 'A phone stopped getting cloud alerts';
const CLOUD_PHONE_REMOVED = 'A phone was removed from your cloud host';
const CLOUD_MOVED = 'A phone’s cloud alerts were moved';

const FIRST = 'ExponentPushToken[first-phone]';
const SECOND = 'ExponentPushToken[second-phone]';
const EMAIL = 'person@example.com';

const receiptKeys = generateKeyPairSync('ed25519');
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A Cursor user-confirmation receipt, the second sign-in provider here. */
function cursorReceipt(state: string): string {
  const head = `${b64({ alg: 'EdDSA', typ: 'origin-user-confirmation-receipt+jwt', kid: 'k' })}.${b64({
    iss: 'https://api.cursor.com/v1/origin',
    aud: 'cursor-app',
    state,
    exp: Math.floor(Date.now() / 1000) + 300,
    sub: 'user_1',
    jti: randomUUID(),
    email: EMAIL,
  })}`;
  return `${head}.${sign(null, Buffer.from(head), receiptKeys.privateKey).toString('base64url')}`;
}

describe('account notices', () => {
  let dir: string;
  let path: string;
  let handle: RelayServerHandle;
  let origin: string;
  let lines: string[];
  let pushed: CloudPushMessage[];
  /** How many messages each request to Expo carried. */
  let requests: number[];
  /** Added to the relay's clock. */
  let ahead: number;
  let expoStatus: number;
  const sockets: Sock[] = [];

  const fakeFetch = (async (url: string, init?: RequestInit) => {
    const href = String(url);
    if (href === EXPO_PUSH_URL) {
      const messages = JSON.parse(String(init!.body)) as CloudPushMessage[];
      requests.push(messages.length);
      if (expoStatus === 200) pushed.push(...messages);
      return new Response('{"data":[]}', { status: expoStatus });
    }
    if (href.endsWith('/login/oauth/access_token')) return Response.json({ access_token: (JSON.parse(String(init!.body)) as { code: string }).code });
    const subject = String((init?.headers as Record<string, string> | undefined)?.Authorization).replace('Bearer ', '');
    if (href === 'https://api.github.com/user') return Response.json({ id: Number(subject) });
    if (href === 'https://api.github.com/user/emails') return Response.json([{ email: subject === '1' ? EMAIL : `other${subject}@example.com`, primary: true, verified: true }]);
    return Response.json({ keys: [{ ...receiptKeys.publicKey.export({ format: 'jwk' }), kid: 'k' }] });
  }) as typeof fetch;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'account-notices-'));
    path = join(dir, 'accounts.sqlite');
    lines = [];
    pushed = [];
    requests = [];
    ahead = 0;
    expoStatus = 200;
    handle = await startRelayServer({
      skipSocketMode: true,
      port: 0,
      host: '127.0.0.1',
      accountsPath: path,
      onLog: (line) => lines.push(line),
      relayOAuth: { github: { clientId: 'gh-app', clientSecret: 'gh-secret' }, cursor: { clientId: 'cursor-app' } },
      cloudClock: () => Date.now() + ahead,
      cloudDeadman: { sweepMs: 20 },
      fetchImpl: fakeFetch,
    });
    origin = `http://127.0.0.1:${handle.port}`;
  });

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function signIn(opts: { provider?: 'github' | 'cursor'; subject?: string; linkTo?: string } = {}): Promise<string> {
    const provider = opts.provider ?? 'github';
    const state = randomUUID();
    await fetch(`${origin}/remote/login`, { method: 'POST', body: JSON.stringify({ provider, state, accountToken: opts.linkTo }) });
    const proof = provider === 'github' ? `code=${opts.subject ?? '1'}` : `confirmation_receipt=${cursorReceipt(state)}`;
    await fetch(`${origin}/remote/oauth/callback?state=${state}&${proof}`);
    const result = (await (await fetch(`${origin}/remote/oauth/result?state=${state}`)).json()) as { credential: string };
    return result.credential;
  }

  const open = async () => {
    const socket = await connect(`ws://127.0.0.1:${handle.port}${REMOTE_RELAY_PATH}`);
    sockets.push(socket);
    return socket;
  };

  /** Everything sent on this socket so far has been handled. */
  const settled = async (socket: Sock) => {
    socket.send({ type: 'ping' });
    await socket.waitFor('pong');
  };

  const register = (deviceId: string) => ({ type: 'host_register', deviceId, deviceLabel: 'Person’s Mac', hostSecret: 's'.repeat(40) });

  async function registerMac(deviceId: string, accountToken: string) {
    const mac = await open();
    mac.send({ ...register(deviceId), accountToken });
    await mac.waitFor('registered');
    return mac;
  }

  async function pair(mac: Sock) {
    mac.send({ type: 'host_pair' });
    const { code } = await mac.waitFor('pairing_code');
    const phone = await open();
    phone.send({ type: 'pair', code });
    const { sessionToken } = await phone.waitFor('paired');
    return { phone, sessionToken: String(sessionToken) };
  }

  async function alertsOn(phone: Sock, token: string, sessionTokens: string[]) {
    phone.send({ type: 'push_register', token, sessionTokens });
    await settled(phone);
  }

  /** A new account with one Mac and one phone that has alerts on. */
  async function account() {
    const credential = await signIn();
    const mac = await registerMac('mac-1', credential);
    const first = await pair(mac);
    await alertsOn(first.phone, FIRST, [first.sessionToken]);
    return { credential, mac, ...first };
  }

  const got = () => pushed.map((message) => [message.to, message.body]);
  const minutesLater = async (minutes: number) => {
    ahead += minutes * 60_000;
    await new Promise((resolve) => setTimeout(resolve, 100));
  };
  const forgetMac = (accountToken: string, deviceId: string) => fetch(`${origin}/remote/macs/forget`, { method: 'POST', body: JSON.stringify({ accountToken, deviceId }) });

  it('says nothing while a new account signs in and sets up its first Mac and phone', async () => {
    await account();
    expect(pushed).toEqual([]);
  });

  it('tells the phone of a new sign-in, sign-in provider, Mac and paired phone', async () => {
    const { credential } = await account();
    await signIn();
    expect(got()).toEqual([[FIRST, SIGN_IN]]);
    pushed.length = 0;
    await signIn({ provider: 'cursor', linkTo: credential });
    expect(got()).toEqual([[FIRST, SIGN_IN], [FIRST, PROVIDER]]);
    pushed.length = 0;
    const mac = await registerMac('mac-2', credential);
    expect(got()).toEqual([[FIRST, MAC_ADDED]]);
    pushed.length = 0;
    const second = await pair(mac);
    await alertsOn(second.phone, SECOND, [second.sessionToken]);
    // Only the phone the account already had: the new one registers afterwards.
    expect(got()).toEqual([[FIRST, PHONE_PAIRED]]);
    expect(pushed[0]).toMatchObject({ title: 'Sideboard', data: { kind: 'needs_you' } });
  });

  it('says nothing for another account’s sign-in', async () => {
    await account();
    await signIn({ subject: '2' });
    expect(pushed).toEqual([]);
  });

  it('says nothing when a Mac or a phone reconnects', async () => {
    const { credential, mac, phone, sessionToken } = await account();
    phone.close();
    mac.close();
    await registerMac('mac-1', credential);
    const again = await open();
    again.send({ type: 'resume', sessionToken });
    await again.waitFor('paired');
    await alertsOn(again, FIRST, [sessionToken]);
    expect(pushed).toEqual([]);
  });

  it('tells the phones of the time of the event, whatever is registered or removed before it goes', async () => {
    const { credential } = await account();
    expoStatus = 503;
    const added = await signIn();
    const mac = await registerMac('mac-2', added);
    const second = await pair(mac);
    await alertsOn(second.phone, SECOND, [second.sessionToken]);
    await forgetMac(added, 'mac-1'); // takes the first phone's registration with it
    expect(await signIn()).not.toBe(credential);
    expoStatus = 200;
    await minutesLater(2);
    const to = (body: string) => pushed.filter((message) => message.body === body).map((message) => message.to).sort();
    expect(to(MAC_ADDED)).toEqual([FIRST]);
    expect(to(PHONE_PAIRED)).toEqual([FIRST]);
    // The removal itself also reaches the phone that lost its registration.
    expect(to(MAC_REMOVED)).toEqual([FIRST, SECOND]);
  });

  it('says a Mac was removed only when that took a phone’s alerts with it', async () => {
    const { credential } = await account();
    await registerMac('mac-2', credential);
    pushed.length = 0;
    await forgetMac(credential, 'mac-2');
    expect(pushed).toEqual([]);
    await forgetMac(credential, 'mac-1');
    expect(got()).toEqual([[FIRST, MAC_REMOVED]]);
  });

  it('tells the other phones when one turns its alerts off', async () => {
    const { credential, phone } = await account();
    const second = await pair(await registerMac('mac-2', credential));
    await alertsOn(second.phone, SECOND, [second.sessionToken]);
    pushed.length = 0;
    await alertsOn(phone, FIRST, []);
    expect(got()).toEqual([[SECOND, PHONE_OFF]]);
    await alertsOn(phone, FIRST, []);
    expect(pushed).toHaveLength(1);
  });

  it('tells the new phone when the one it replaced on a Mac drops off', async () => {
    const { mac, sessionToken } = await account();
    const second = await pair(mac);
    await alertsOn(second.phone, SECOND, [second.sessionToken]);
    expect(got()).toEqual([[FIRST, PHONE_PAIRED]]);
    pushed.length = 0;
    // The first phone's pairing no longer works, so the next registration it sends drops it.
    await alertsOn(await open(), FIRST, [sessionToken]);
    expect(got()).toEqual([[SECOND, PHONE_OFF]]);
  });

  it('caps each notice, however often a phone pairs again', async () => {
    const { mac, phone } = await account();
    phone.close();
    const paired = () => pushed.filter((message) => message.body === PHONE_PAIRED).length;
    for (let i = 0; i < 5; i++) await pair(mac);
    expect(paired()).toBe(2);
    // Its own count: another kind still gets through.
    await signIn();
    expect(pushed.at(-1)?.body).toBe(SIGN_IN);
    for (let round = 0; round < 4; round++) {
      await minutesLater(16);
      for (let i = 0; i < 3; i++) await pair(mac);
    }
    expect(paired()).toBe(6);
    // Deleting some other account keeps this one's count.
    const store = new RelayAccountStore(path);
    const other = store.signIn({ issuer: 'https://github.com', subject: '9', email: null, emailVerified: false });
    store.revokeAccount(other.accountId);
    store.close();
    await pair(mac);
    expect(paired()).toBe(6);
  });

  /** What the relay holds to limit account notices. */
  const counts = () => {
    const db = openDatabase(path);
    const rows = db.prepare('SELECT * FROM account_notice_counts').all() as Record<string, unknown>[];
    db.close();
    return rows;
  };

  it('keeps which notice went and when for a day, and no longer, with nothing else to prompt it', async () => {
    await account();
    await signIn();
    expect(counts().map((row) => [Object.keys(row).sort(), row.kind])).toEqual([[['account_id', 'kind', 'sent_at'], 'signed_in']]);
    await minutesLater(23 * 60);
    expect(counts()).toHaveLength(1);
    await minutesLater(61);
    expect(counts()).toEqual([]);
    const db = openDatabase(path);
    expect(db.prepare('SELECT COUNT(*) AS n FROM cloud_push_sent').get()).toEqual({ n: 0 });
    db.close();
  });

  it('tells every phone, 100 to a request, and counts the event once', async () => {
    const { phone, sessionToken } = await account();
    const more = Array.from({ length: 150 }, (_, i) => `ExponentPushToken[later-phone-${i}]`);
    for (const token of more) phone.send({ type: 'push_register', token, sessionTokens: [sessionToken] });
    await settled(phone);
    await signIn();
    expect(pushed.map((message) => message.to).sort()).toEqual([FIRST, ...more].sort());
    expect(requests).toEqual([100, 51]);
    expect(counts()).toHaveLength(1);
    await signIn();
    expect(pushed).toHaveLength(302);
  });

  it('drops a deleted account’s phone registrations, so its Mac starts clean under another account', async () => {
    const { sessionToken } = await account();
    const store = new RelayAccountStore(path);
    const { accountId } = store.signIn({ issuer: 'https://github.com', subject: '1', email: null, emailVerified: false });
    store.revokeAccount(accountId);
    expect(store.pushTokensFor('mac-1')).toEqual([]);
    store.close();
    pushed.length = 0;
    await registerMac('mac-1', await signIn({ subject: '2' }));
    // The relay still has the old phone's pairing in memory; it no longer counts.
    await alertsOn(await open(), FIRST, [sessionToken]);
    await signIn({ subject: '2' });
    expect(pushed).toEqual([]);
  });

  it('gives a newly registered Mac none of the registrations left under its id', async () => {
    const store = new RelayAccountStore(path);
    store.replacePushToken(FIRST, ['mac-1']);
    await registerMac('mac-1', await signIn({ subject: '2' }));
    expect(store.pushTokensFor('mac-1')).toEqual([]);
    store.close();
  });

  it('keeps no address, and logs no phone token or email', async () => {
    const { credential } = await account();
    await signIn();
    await forgetMac(credential, 'mac-1');
    const log = lines.join('\n');
    expect(log).toContain('account event: mac_forgotten');
    for (const secret of ['ip=', '127.0.0.1 ', FIRST, EMAIL, credential]) expect(log).not.toContain(secret);
    const db = openDatabase(path);
    expect(db.prepare('SELECT COUNT(*) AS n FROM account_events').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM cloud_notices').get()).toEqual({ n: 0 });
    db.close();
  });

  /** `account()`, a second phone on another Mac, and a cloud host where the first phone has cloud alerts on. */
  async function cloudAlerts() {
    const { credential, phone, sessionToken } = await account();
    const second = await pair(await registerMac('mac-2', credential));
    await alertsOn(second.phone, SECOND, [second.sessionToken]);

    const identity = generateSigningKeyPair();
    const ownerSecret = generateOwnerSecret();
    const owner = generateSigningKeyPair();
    const key = generateSigningKeyPair();
    const enrollment = await enrollRemoteCloudHost({ accountToken: credential, origin, label: 'cloud', bootstrapKey: bootstrapKeyPair(ownerSecret).publicKey });
    const host = await open();
    host.send({ type: 'host_register', kind: 'cloud', deviceId: enrollment.deviceId, deviceLabel: 'x', hostSecret: 'h'.repeat(40), identityKey: identity.publicKey, enrollToken: enrollment.enrollToken });
    await host.waitFor('registered');
    const append = async (entry: unknown) => {
      host.send({ type: 'cloud_log_append', entries: [entry] });
      await host.waitFor('cloud_log_ack');
    };
    const entry = (counter: number, kind: string, target: object) => signLogEntry(owner.secretKey, { host: identity.publicKey, counter, kind, target: target as never, time: counter });
    await append(signOwnerBound({ ownerSecretKey: owner.secretKey, ownerSecret, host: identity.publicKey, counter: 1, time: 1 }));
    await append(entry(2, 'add-client', { client: key.publicKey, label: 'phone' }));

    /** `cloud_push_register`, signed with the phone's enrolled key. */
    const cloudRegister = async (token: string, on = true) => {
      const fields = { deviceId: enrollment.deviceId, token, keyId: key.publicKey, on };
      const socket = await open();
      socket.send({ type: 'cloud_push_register', ...fields, sessionTokens: [sessionToken], sig: signLine(key.secretKey, LINE_PREFIX.push, cloudPushSigningBytes(fields)) });
      await socket.waitFor('cloud_push_registered');
    };
    await cloudRegister(FIRST);
    pushed.length = 0;
    return { phone, sessionToken, key, append, entry, cloudRegister };
  }

  it('tells the other phones when a phone with cloud alerts is removed from the cloud host', async () => {
    const { key, append, entry } = await cloudAlerts();
    await append(entry(3, 'remove-client', { client: key.publicKey, upTo: 0, ids: [] }));
    expect(got()).toEqual([[SECOND, CLOUD_PHONE_REMOVED]]);
    await append(entry(4, 'add-client', { client: generateSigningKeyPair().publicKey, label: 'other' }));
    expect(pushed).toHaveLength(1);
  });

  it('says only cloud alerts stopped when a phone turns those off and keeps its Macs’', async () => {
    const { cloudRegister } = await cloudAlerts();
    await cloudRegister('', false);
    expect(got()).toEqual([[SECOND, CLOUD_OFF]]);
    await cloudRegister('', false); // nothing left to turn off
    expect(pushed).toHaveLength(1);
  });

  it('says once that a phone turned everything off, Mac alerts first as the app does', async () => {
    const { phone, cloudRegister } = await cloudAlerts();
    await alertsOn(phone, FIRST, []);
    await cloudRegister('', false);
    expect(got()).toEqual([[SECOND, PHONE_OFF]]);
  });

  it('says each thing that stopped when the cloud alerts go first', async () => {
    const { phone, cloudRegister } = await cloudAlerts();
    await cloudRegister('', false);
    await alertsOn(phone, FIRST, []);
    expect(got()).toEqual([[SECOND, CLOUD_OFF], [SECOND, PHONE_OFF]]);
  });

  it('still says cloud alerts stopped if the phone’s Mac alerts came back in between', async () => {
    const { phone, sessionToken, cloudRegister } = await cloudAlerts();
    await alertsOn(phone, FIRST, []);
    await alertsOn(phone, FIRST, [sessionToken]);
    await cloudRegister('', false);
    expect(got()).toEqual([[SECOND, PHONE_OFF], [SECOND, CLOUD_OFF]]);
  });

  it('tells the phones an account had when a cloud registration moves to another token', async () => {
    const { cloudRegister } = await cloudAlerts();
    await cloudRegister(FIRST); // the same again, as on each return to the app
    expect(pushed).toEqual([]);
    const moved = 'ExponentPushToken[third-phone]';
    await cloudRegister(moved);
    // The phone that lost its cloud alerts hears of it; the one that took them does not.
    expect(got().sort()).toEqual([[FIRST, CLOUD_MOVED], [SECOND, CLOUD_MOVED]]);
  });

  it('caps the notices of a cloud registration that keeps moving', async () => {
    const { cloudRegister } = await cloudAlerts();
    for (let i = 0; i < 6; i++) await cloudRegister(`ExponentPushToken[moving-phone-${i}]`);
    expect(pushed.filter((message) => message.body === CLOUD_MOVED && message.to === SECOND)).toHaveLength(2);
  });
});
