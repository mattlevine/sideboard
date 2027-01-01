import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPhoneCloud, type PhoneCloud } from '../../../../apps/mobile/phone-cloud-core.ts';
import { known, phoneQueuedWhy, phoneStartingText, STARTING_QUIET_MS } from '../../../../apps/mobile/phone-cloud-why.ts';
import { dispatchPhoneCloud, setPhoneCloudEnroller } from '../remote/phone-cloud.js';
import { addClient } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import type { OutboxOp } from './client/client-state.js';
import { HostWorkspaces } from './host/host-workspaces.js';
import { ensureTemplate, mintStackTokens } from './sprites/provision.js';
import { parseSpritesEnv, startSpritesPool } from './sprites/serve-sprites.js';
import { SpritesHttp } from './sprites/sprites-http.js';
import { openWs, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { startFakeSprites } from './testing/fake-sprites-http.js';
import { approveAsOwner } from './testing/flows.js';
import { mirrorMac } from './testing/mirror-mac.js';
import { seedSignIn } from './testing/sign-in.js';
import { ownerMacOnline } from './host/host-mirror-ops.js';

/**
 * A new chat from the phone that has not started says why (§25.7, C11): the
 * phone's own modules against a real relay and cloud host, and the Sprites
 * pool on the fake Sprites server.
 */

const memory = () => {
  const map = new Map<string, string>();
  return { map, getItem: async (k: string) => map.get(k) ?? null, setItem: async (k: string, v: string) => void map.set(k, v), removeItem: async (k: string) => void map.delete(k) };
};

async function eventually(check: () => Promise<boolean> | boolean, label: string, ms = 20_000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('a new chat that has not started says why', { timeout: 90_000 }, () => {
  let stack: CloudStack | undefined;
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    setPhoneCloudEnroller(null);
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
    stack = undefined;
    vi.unstubAllEnvs();
  });

  async function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'phone-starting-'));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'data'));
    vi.stubEnv('SIDEBOARD_CLOUD_DIR', join(dir, 'cloud'));
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    closers.push(() => mac.close());

    const net = { down: false };
    const storage = memory();
    const secure = memory();
    const launch = (extra: { createWaitMs?: number } = {}) => {
      const app = createPhoneCloud({ ...extra, storage, secure, randomBytes: (n) => new Uint8Array(randomBytes(n)), openSocket: (url) => openWs(net.down ? 'ws://127.0.0.1:9' : url) });
      closers.push(() => app.close());
      return app;
    };
    const app = launch();
    await enrol(app, mac);
    const tokens = [stack.phoneSession];
    const refresh = (of: PhoneCloud = app, sessions = tokens) => of.refresh(stack!.relayUrl, sessions);
    await eventually(async () => (await refresh(), app.view().connected), 'connected');
    const start = (of: PhoneCloud = app, sessions = tokens, projectId = 'p') =>
      of.startChat(stack!.relayUrl, sessions, { projectId, project: 'app', repo: 'owner/app', branch: '', harness: 'claude', text: 'Hello' });
    const chat = (of: PhoneCloud = app) => of.view().mirror.starting?.[0];
    const row = (of: PhoneCloud = app) => phoneStartingText(chat(of)!, of.view().blocked);
    return { dir, mac, app, net, storage, launch, tokens, refresh, start, chat, row };
  }

  async function enrol(app: PhoneCloud, mac: CloudClient) {
    setPhoneCloudEnroller(async (publicKey, label) => {
      await addClient(mac, publicKey, label);
      return { deviceId: stack!.deviceId, hostKey: mac.hostKey!, bootstrapKey: mac.state.bootstrapKey!, label };
    });
    await app.hydrate();
    app.requestEnroll();
    const command = (await app.pendingEnrollCommand())!;
    const reply = await new Promise<object>((resolve) => dispatchPhoneCloud(command.text, resolve));
    app.applyReply(JSON.parse(JSON.stringify(reply)) as Record<string, unknown>, true);
  }

  /** This stack has no workspaces: the host's refusal is the proof that the create reached it. */
  const reached = (t: Awaited<ReturnType<typeof setup>>, of: PhoneCloud = t.app, sessions = t.tokens) =>
    eventually(async () => (await t.refresh(of, sessions), t.chat(of)?.failed !== undefined), 'the host answering the create');

  it('says the cloud host is offline, and sends once it is back', async () => {
    const t = await setup();
    stack!.stopHost();
    await eventually(async () => (await t.refresh(), t.app.view().blocked !== undefined), 'the phone seeing it');
    await t.start();
    expect(t.row()).toBe('Not started yet: your cloud host is offline.');
    await stack!.startHost();
    await until(() => stack!.host.relayMerged, 5000, 'host back');
    await reached(t);
    expect(t.app.view().blocked).toBeUndefined();
    expect(t.row()).toMatch(/^Did not start: Your cloud host has no workspaces yet/);
  });

  it('says the relay did not answer', async () => {
    const t = await setup();
    t.app.close();
    t.net.down = true;
    const app = t.launch();
    await t.refresh(app);
    await t.start(app);
    await t.refresh(app);
    expect(t.row(app)).toBe('Not started yet: the relay did not answer.');
  });

  it('says the audit copy does not match, and that removing the phone loses the message', async () => {
    const t = await setup();
    t.app.close();
    const saved = JSON.parse(t.storage.map.get('sideboard.cloud-client')!) as { state: { auditTip: { seq: number; hash: string } } };
    saved.state.auditTip.hash = 'not-the-hosts';
    t.storage.map.set('sideboard.cloud-client', JSON.stringify(saved));
    const app = t.launch();
    await t.refresh(app);
    await t.start(app);
    await t.refresh(app);
    expect(t.row(app)).toContain('audit history doesn’t match this phone’s copy');
    expect(t.row(app)).toContain('this message and anything else not yet sent from this phone will be lost');
    expect(t.chat(app)?.failed).toBeUndefined();
  });

  it('does not send the person to remove the phone when the host’s own audit log is damaged', async () => {
    const t = await setup();
    stack!.stopHost();
    const file = join(stack!.dataDir, 'audit.jsonl');
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    const mid = Math.floor(lines.length / 2);
    const entry = JSON.parse(lines[mid]!) as { data: Record<string, unknown> };
    lines[mid] = JSON.stringify({ ...entry, data: { ...entry.data, altered: true } });
    writeFileSync(file, `${lines.join('\n')}\n`);
    await stack!.startHost();
    await until(() => stack!.host.relayMerged, 5000, 'host back');
    const damaged = 'your cloud host’s own audit log is damaged';
    await eventually(async () => (await t.refresh(), Boolean(t.app.view().blocked?.includes(damaged))), 'the damaged log');
    await t.start();
    expect(t.row()).toContain(damaged);
    expect(t.row()).toContain('Removing this phone would not fix it, and would lose this message');

    // A phone added afresh, as removing and adding would, is told the same.
    const storage = memory();
    const secure = memory();
    const again = createPhoneCloud({ storage, secure, randomBytes: (n) => new Uint8Array(randomBytes(n)), openSocket: openWs });
    closers.push(() => again.close());
    await enrol(again, t.mac);
    await eventually(async () => (await t.refresh(again), Boolean(again.view().blocked?.includes(damaged))), 'the added phone');
  });

  it('reaches the cloud when another account’s pairing is listed first', async () => {
    const t = await setup();
    const other = stack!.accounts.signIn({ issuer: 'https://github.com', subject: '43', email: 'other@example.com', emailVerified: true }).credential;
    stack!.accounts.authorizeHost({ accountToken: other, deviceId: 'mac-other', deviceLabel: 'Other Mac', hostSecret: 'other-secret' });
    const otherSession = randomBytes(24).toString('hex');
    stack!.accounts.savePhoneSession('mac-other', otherSession);
    const sessions = [otherSession, ...t.tokens];
    t.mac.close(); // the cloud takes a new chat only with the Mac off
    await eventually(async () => (await t.refresh(), !t.app.view().mirror.macOnline), 'the Mac off');
    t.app.close();
    const app = t.launch();
    await t.start(app, sessions);
    await reached(t, app, sessions);
    expect(t.chat(app)?.failed).toMatch(/no workspaces yet/);
  });

  /** A Sprites pool with no create left: the fork is refused, and the host cannot say the machine was not made. */
  async function spentSpritesPool(t: Awaited<ReturnType<typeof setup>>) {
    const server = await startFakeSprites();
    closers.push(() => server.close());
    const admin = new SpritesHttp(server.fake.orgToken(), server.url);
    const template = await ensureTemplate(admin, { stack: 'sbsp', release: '1', policy: [{ action: 'deny', domain: '*' }] });
    const tokens = await mintStackTokens(admin, { stack: 'sbsp', release: '1', maxSprites: 0 });
    seedSignIn(stack!.host);
    const { pool } = startSpritesPool(
      stack!.host,
      new HostWorkspaces(stack!.host),
      parseSpritesEnv(JSON.stringify({ stack: 'sbsp', release: '1', templateCheckpoint: template.checkpoint }))!,
      { host: tokens.host.token, fork: tokens.fork.token, usage: tokens.usage.token },
      () => {},
      { api: (token) => new SpritesHttp(token, server.url), routerPort: 0, routerHost: '127.0.0.1' },
    );
    const repo = join(t.dir, 'repos', 'app');
    const mirror = mirrorMac(() => t.mac, { projects: () => [repo], repoSlug: () => 'owner/app' });
    closers.push(() => mirror.close());
    await mirror.pass();
    await eventually(async () => (await t.refresh(), Boolean(t.app.view().mirror.projects?.length)), 'the project');
    t.mac.close();
    // While the host still counts the Mac on, the phone gives the start up to it.
    await eventually(() => !ownerMacOnline(stack!.host), 'the host to see the Mac gone');
    // The pool refuses creates outright until it has read the platform once.
    await eventually(() => pool.ready, 'the pool');
    return { pool, projectId: t.app.view().mirror.projects![0]!.id };
  }

  it('says why when the Sprites create is not confirmed', async () => {
    const t = await setup();
    const { projectId } = await spentSpritesPool(t);
    await t.start(t.app, t.tokens, projectId);
    await eventually(async () => (await t.refresh(), Boolean(t.chat()?.waiting)), 'why');
    expect(t.row()).toMatch(/^Not started yet: the new workspace was not confirmed \(.*sprite_create_limit/);
    expect(t.chat()?.failed).toBeUndefined();
  });

  it('says why when the host’s answer comes after the phone stopped waiting', async () => {
    const t = await setup();
    const { pool, projectId } = await spentSpritesPool(t);
    const create = pool.create.bind(pool);
    // Longer than this phone waits for a reply (10 s).
    pool.create = async (...args) => (await new Promise((r) => setTimeout(r, 13_000)), create(...args));
    t.app.close();
    const app = t.launch({ createWaitMs: 10_000 });
    await t.refresh(app);
    await t.start(app, t.tokens, projectId);
    await eventually(() => t.row(app) === 'Not started yet: your cloud host has not answered.', 'the phone to stop waiting');
    // No further pass, so nothing is sent again: only the late reply can change the row.
    await eventually(() => t.row(app).includes('sprite_create_limit'), 'the late reply', 8000);
    expect(t.chat(app)?.failed).toBeUndefined();
  });

  it('says something after a long silence, and what an older operation ahead of it waits on', () => {
    const at = 1_000_000;
    expect(phoneStartingText({ at }, undefined, at + STARTING_QUIET_MS - 1)).toBe('Starting in your cloud…');
    expect(phoneStartingText({ at }, undefined, at + STARTING_QUIET_MS)).toBe('Not started yet: no answer from your cloud host yet.');
    const op = (opId: string, why?: string) => ({ op: { opId, target: 'host' }, ...(why ? { why } : {}) }) as unknown as OutboxOp;
    expect(phoneQueuedWhy([op('older', 'held'), op('create')], 'create', 'send')).toBe('your cloud host is waiting for one of your devices to check in');
    expect(phoneQueuedWhy([op('older', 'held')], 'create', 'send')).toBeUndefined();
    expect(known('mirror-list timed out')).toBe('your cloud host has not answered');
  });
});
