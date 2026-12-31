import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { registerCloudPush } from '../../../../apps/mobile/push-plan.ts';
import { connect, type Sock } from '../relay/cloud-test-socket.js';
import { enrollRemoteCloudHost } from '../relay/cloud-http.js';
import { startRelayServer } from '../relay/server.js';
import { EXPO_PUSH_URL } from '../remote/push.js';
import { lockCloud, removeClient } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { openCards, raiseCard, resolveCard } from './host/host-journal-ops.js';
import { meterCost } from './host/pool-cost.js';
import type { WorkspacePoolManager } from './host/host-pool.js';
import { bootstrapKeyPair, generateOwnerSecret, generateSigningKeyPair } from './keys.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { canary, openWs, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';

const TOKEN = 'ExponentPushToken[phone-one-token]';
const FAST = { tickMs: 10, retryMs: 100 };
const settle = () => new Promise((r) => setTimeout(r, 300));

type Sent = { to: string; title: string; body: string; data: { cloud: string; kind: string } };

/** What the relay handed Expo, and a way to make Expo fail. */
function fakeExpo() {
  const sent: Sent[] = [];
  const raw: string[] = [];
  let failing = 0;
  let hanging = 0;
  let hung = 0;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) !== EXPO_PUSH_URL) return fetch(url, init);
    if (failing > 0) {
      failing -= 1;
      return new Response('down', { status: 503 });
    }
    if (hanging > 0) {
      hanging -= 1;
      hung += 1;
      return new Promise<Response>(() => {});
    }
    raw.push(String(init?.body));
    sent.push(...(JSON.parse(String(init?.body)) as Sent[]));
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  }) as typeof fetch;
  return { sent, raw, fetchImpl, failNext: (n: number) => void (failing = n), hangNext: () => void (hanging = 1), hung: () => hung };
}

function grepTree(dir: string, needle: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return grepTree(path, needle);
    return readFileSync(path).includes(needle) ? [path] : [];
  });
}

describe('the cloud host pushes to its owner’s phone', () => {
  let stack: CloudStack;
  const sockets: Sock[] = [];
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.close();
    await stack?.close();
    for (const close of closers.splice(0)) await close();
  });

  /** A bound host that is serving, with one enrolled phone that asked for alerts. */
  async function withPhone(via?: () => Promise<string>) {
    const expo = fakeExpo();
    stack = await startCloudStack({ fetchImpl: expo.fetchImpl });
    await stack.startHost({ pushTimes: FAST, ...(via ? { relayUrl: await via() } : {}) });
    await until(() => stack.host.relayMerged);
    const { mac } = await approveAsOwner(stack);
    const phone = await addPhone(stack, mac);
    expect(await register(phone)).toBe(true);
    return { expo, mac, phone };
  }

  const register = (phone: CloudClient, over: Partial<Parameters<typeof registerCloudPush>[0]> = {}) =>
    registerCloudPush({ openSocket: openWs, relayUrl: stack.relayUrl, deviceId: stack.deviceId, secretKey: phone.device.secretKey, token: TOKEN, on: true, sessionTokens: [stack.phoneSession], ...over });

  const card = (askId: string, words = 'Monthly spend budget reached') => raiseCard(stack.host, { askId, kind: 'notice', fields: { title: words, project: words } });

  /** Stands between the host and a relay, so a test can change what the host reaches. */
  async function relayProxy(target: () => string, fromRelay: (msg: string) => string = (msg) => msg) {
    const fromHost: string[] = [];
    const proxy = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    proxy.on('connection', (down) => {
      const up = new WebSocket(target());
      const early: string[] = [];
      down.on('message', (data) => {
        fromHost.push((JSON.parse(String(data)) as { type: string }).type);
        if (up.readyState === up.OPEN) up.send(String(data));
        else early.push(String(data));
      });
      up.on('open', () => early.splice(0).forEach((m) => up.send(m)));
      up.on('message', (data) => down.send(fromRelay(String(data))));
      down.on('close', () => up.close());
      up.on('close', () => down.close());
    });
    closers.push(() => proxy.close());
    await new Promise((r) => proxy.once('listening', r));
    return { url: `ws://127.0.0.1:${(proxy.address() as { port: number }).port}`, fromHost, drop: () => proxy.clients.forEach((c) => c.terminate()) };
  }

  it('sends exactly one push for one budget card, with nothing from the card in it', async () => {
    const { expo } = await withPhone();
    const secret = canary();
    card(`budget-80-${secret}`, `Cloud workspaces spent ${secret}`);
    card(`budget-80-${secret}`, `Cloud workspaces spent ${secret}`); // the meter comes round again
    await until(() => expo.sent.length > 0);
    await settle();
    expect(expo.sent).toHaveLength(1);
    expect(expo.sent[0]).toEqual({ to: TOKEN, title: 'Sideboard', body: 'Your cloud needs you', data: { cloud: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/), kind: 'needs_you' }, sound: 'default', priority: 'high' });
    expect(expo.raw.join('')).not.toContain(secret);
    expect(grepTree(join(stack.dir, 'relay'), secret)).toEqual([]);
    expect(stack.relayLog.join('\n')).not.toContain(secret);
  });

  it('pushes for the real spend meter’s card once, and not again after a restart', async () => {
    const { expo } = await withPhone();
    const pool = { host: stack.host, limits: { maxMonthlyCents: 1000 }, fly: { monthCents: async () => 850 }, config: { app: 'a' }, costWarned: null, budgetStopped: null } as unknown as WorkspacePoolManager;
    await meterCost(pool, 1);
    await until(() => expo.sent.length > 0);
    await stack.startHost({ pushTimes: FAST });
    await until(() => stack.host.relayMerged);
    Object.assign(pool, { host: stack.host, costWarned: null }); // the meter forgot it had warned
    await meterCost(pool, 1);
    await settle();
    expect(expo.sent).toHaveLength(1);
    expect(openCards(stack.host)).toHaveProperty('spend-80-1');
  });

  it('asks again when Expo took nothing, and alerts once', async () => {
    const { expo } = await withPhone();
    expo.failNext(2);
    card('budget-100-1');
    await until(() => expo.sent.length > 0);
    await settle();
    expect(expo.sent).toHaveLength(1);
  });

  it('still alerts when the relay is redeployed before Expo answers', async () => {
    let target = '';
    let proxy!: Awaited<ReturnType<typeof relayProxy>>;
    const { expo } = await withPhone(async () => {
      target = stack.relayUrl;
      proxy = await relayProxy(() => target);
      return proxy.url;
    });
    expo.hangNext();
    card('budget-100-1');
    await until(() => expo.hung() === 1);
    // The new relay opens the same database; the old one never answers again.
    const next = await startRelayServer({ skipSocketMode: true, port: 0, host: '127.0.0.1', accountsPath: stack.accountsPath, fetchImpl: expo.fetchImpl });
    closers.push(() => next.close());
    target = stack.relayUrl.replace(`:${stack.relay.port}/`, `:${next.port}/`);
    proxy.drop();
    await until(() => expo.sent.length > 0, 10_000, 'the host to ask the new relay');
    await settle();
    expect(expo.sent).toHaveLength(1);
  }, 20_000);

  it('refuses another stack’s host, and a phone asking for another stack', async () => {
    const { expo, phone } = await withPhone();
    const other = stack.accounts.signIn({ issuer: 'https://github.com', subject: '43', email: null, emailVerified: false }).credential;
    const enrollment = await enrollRemoteCloudHost({ accountToken: other, origin: stack.origin, label: 'Theirs', bootstrapKey: bootstrapKeyPair(generateOwnerSecret()).publicKey });
    const theirs = await connect(stack.relayUrl);
    sockets.push(theirs);
    theirs.send({ type: 'host_register', kind: 'cloud', deviceId: enrollment.deviceId, deviceLabel: 'x', hostSecret: 'h'.repeat(40), identityKey: generateSigningKeyPair().publicKey, enrollToken: enrollment.enrollToken });
    await theirs.waitFor('registered');
    // Their host names no phone: naming our device changes nothing.
    theirs.send({ type: 'cloud_push', kind: 'needs_you', id: 'a'.repeat(22), deviceId: stack.deviceId });
    expect((await theirs.waitFor('cloud_push_ack')).result).toBe('nobody');
    // Our phone cannot bind to their host with our account, nor we to ours with theirs.
    expect(await register(phone, { deviceId: enrollment.deviceId })).toBe(false);
    expect(await register(phone, { sessionTokens: ['not-ours'] })).toBe(false);
    // Only a registered cloud host may ask for a push.
    const client = await connect(stack.relayUrl);
    sockets.push(client);
    client.send({ type: 'cloud_attach', deviceId: stack.deviceId, accountToken: stack.macToken });
    await client.waitFor('cloud_attached');
    client.send({ type: 'cloud_push', kind: 'needs_you', id: 'b'.repeat(22) });
    expect((await client.waitFor('error')).message).toBeTruthy();
    await settle();
    expect(expo.sent).toEqual([]);
  });

  it('stops for a removed phone, which cannot ask again', async () => {
    const { expo, mac, phone } = await withPhone();
    await removeClient(mac, phone.device.publicKey);
    await until(() => !stack.host.state.enrolled.includes(phone.device.publicKey));
    card('budget-100-1');
    await settle();
    expect(expo.sent).toEqual([]);
    expect(await register(phone)).toBe(false);
  });

  it('stops on Lock', async () => {
    const { expo, phone } = await withPhone();
    expect((await lockCloud(phone)).relayDisconnect).toBe(true);
    expect(await register(phone)).toBe(false);
    // The host says nothing more; the relay says it has left the account.
    expect(expo.sent.map((m) => [m.to, m.body])).toEqual([[TOKEN, 'A cloud host was removed from your account']]);
  });

  it('takes only an enrolled key’s signature, and lets the phone turn alerts off', async () => {
    const { expo, phone } = await withPhone();
    const stranger = generateSigningKeyPair();
    expect(await register(phone, { secretKey: stranger.secretKey, token: 'ExponentPushToken[stranger-token]' })).toBe(false);
    // Another key turning "off" drops only its own row.
    expect(await register(phone, { secretKey: stranger.secretKey, on: false, token: '' })).toBe(true);
    card('budget-80-1');
    await until(() => expo.sent.length === 1);
    expect(expo.sent[0]!.to).toBe(TOKEN);
    // Off needs no account: the phone may have just dropped its last Mac pairing.
    expect(await register(phone, { on: false, token: '', sessionTokens: [] })).toBe(true);
    resolveCard(stack.host, 'budget-80-1', 'test');
    card('budget-100-1');
    await settle();
    expect(expo.sent).toHaveLength(1);
  });

  it('a held host says only that it is waiting; its cards go once a device has attested', async () => {
    const { expo, mac, phone } = await withPhone();
    mac.close();
    phone.close();
    await stack.startHost({ pushTimes: { ...FAST, heldAfterMs: 100 } });
    await until(() => stack.host.relayMerged);
    card('budget-100-1', `raised in hold ${randomBytes(4).toString('hex')}`);
    await until(() => expo.sent.length > 0);
    await settle();
    expect(expo.sent.map((m) => [m.body, m.data.kind])).toEqual([['Your cloud is waiting. Open Sideboard to resume', 'waiting']]);
    // Saying so opened nothing.
    expect(stack.host.hostState).toBe('hold');
    expect(stack.host.admission('op').allow).toBe(false);
    await phone.connect();
    await phone.openSession();
    await phone.attest();
    await until(() => expo.sent.length > 1);
    await settle();
    expect(expo.sent.map((m) => m.data.kind)).toEqual(['waiting', 'needs_you']);
  });

  it('says nothing to a relay that does not send pushes', async () => {
    const expo = fakeExpo();
    stack = await startCloudStack({ fetchImpl: expo.fetchImpl });
    // An older relay: a proxy that drops `features` and records what the host sends.
    const proxy = await relayProxy(() => stack.relayUrl, (msg) => {
      const { features: _features, ...rest } = JSON.parse(msg) as Record<string, unknown>;
      return JSON.stringify(rest);
    });
    await stack.startHost({ relayUrl: proxy.url, pushTimes: { ...FAST, heldAfterMs: 10 } });
    await until(() => stack.host.relayMerged);
    const { mac } = await approveAsOwner(stack);
    await addPhone(stack, mac);
    card('budget-80-1');
    await settle();
    expect(proxy.fromHost).toContain('host_register');
    expect(proxy.fromHost).not.toContain('cloud_push');
  });
});
