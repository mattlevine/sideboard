import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isolatedStore } from '../agents/registered-mcp-fixtures.js';
import { connectOptionalService, disconnectOptionalService } from '../integrations/optional-services.js';
import { appSettingsPath, loadAppSettings, saveAppSettings } from '../store/app-settings.js';
import { connectorCloudChoicesPath } from '../store/connector-cloud-choices.js';
import { setEnvVar } from '../store/env-vars.js';
import { loadSecretVault } from '../store/secret-vault.js';
import type { CloudClient } from './client/cloud-client.js';
import { CONNECTIONS_UNREADABLE, noteConnectionsListed, sharedConnectionToken, withheldConnectionTokens } from './connection-tokens.js';
import { collectEnvFiles } from './env-files/collect.js';
import { writeReturnedEnvFile } from './env-files/returned.js';
import { releasableItems } from './host/launch-release.js';
import { unstar } from './lead/handback-chats.js';
import { dropEnv, releaseEnv, stageEnv } from './lead/handback-env.js';
import { MacCloudAgent } from './mac-agent.js';
import { setConnectionMacOnly } from './mac-connectors.js';
import { MacMirrorEnv, sentWithout } from './mac-mirror-env.js';
import { updateMacCloudState } from './mac-state.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { agentMessage, mirrorMac, userMessage } from './testing/mirror-mac.js';

/**
 * S1 of sharing the connected Vercel and Supabase tokens with the cloud
 * (docs/system/self-hosted-cloud.md §28), over a real relay and cloud host.
 * No shipped host lists `connections` yet: `hosts.listed` plays one that does.
 * Every token here is made up, and no vendor is called.
 */

const hosts = vi.hoisted(() => ({ listed: true }));

vi.mock('./host/host-automation-wiring.js', async (original) => ({
  ...(await original<typeof import('./host/host-automation-wiring.js')>()),
  welcomeFeatures: () => (hosts.listed ? { features: ['connections'] } : {}),
}));

// Connect checks a token with its vendor: answered here.
vi.mock('../http/fetch.js', async (original) => {
  const real = await original<typeof import('../http/fetch.js')>();
  return {
    ...real,
    httpFetch: (...args: Parameters<typeof real.httpFetch>) => {
      const url = String(args[0]);
      if (url.startsWith('https://api.vercel.com/')) return Promise.resolve(new Response(JSON.stringify({ user: { username: 'made-up' } })));
      if (url.startsWith('https://api.supabase.com/')) return Promise.resolve(new Response(JSON.stringify([{ name: 'made-up' }])));
      return real.httpFetch(...args);
    },
  };
});

let store: ReturnType<typeof isolatedStore>;
let macDir: string;
let stack: CloudStack;
let agent: MacCloudAgent | null = null;
const closers: (() => unknown)[] = [];
const prevEnv = { ...process.env };
let vercel: string;
let supabase: string;

beforeEach(async () => {
  hosts.listed = true;
  store = isolatedStore();
  macDir = join(store.dataDir, 'cloud');
  mkdirSync(macDir, { recursive: true });
  process.env.SIDEBOARD_APP_DATA = store.dataDir;
  process.env.SIDEBOARD_CLOUD_DIR = macDir;
  process.env.SIDEBOARD_SECRET_VAULT = 'plain';
  vercel = `made-up-vercel-${canary()}`;
  supabase = `sbp_${randomBytes(20).toString('hex')}`;
  stack = await startCloudStack();
});

afterEach(async () => {
  agent?.stop();
  agent = null;
  for (const close of closers.splice(0)) await close();
  await stack.close();
  for (const key of ['SIDEBOARD_APP_DATA', 'SIDEBOARD_CLOUD_DIR', 'SIDEBOARD_SECRET_VAULT']) {
    if (prevEnv[key] === undefined) delete process.env[key];
    else process.env[key] = prevEnv[key];
  }
  store.cleanup();
});

/** Saved as Connect saves them, without its call to the vendor. */
function connected(): void {
  const settings = loadAppSettings();
  saveAppSettings({ ...settings, integrations: { ...settings.integrations, vercelToken: vercel, supabaseAccessToken: supabase } });
}

async function startAgent(): Promise<MacCloudAgent> {
  agent = new MacCloudAgent({ relayUrl: stack.relayUrl, accountToken: stack.macToken, dir: macDir });
  await agent.start();
  return agent;
}

/** What `cloud deploy` leaves: this Mac has a cloud host. */
const hostHere = () => void updateMacCloudState((s) => ({ ...s, relay: { deviceId: stack.deviceId, relayUrl: stack.relayUrl, origin: stack.origin } }), macDir);

/** A deployed host and the desktop's agent, waiting for Approve. */
async function deployed(): Promise<MacCloudAgent> {
  updateMacCloudState((s) => ({ ...s, relay: { deviceId: stack.deviceId, relayUrl: stack.relayUrl, origin: stack.origin }, execKey: stack.execKey(), ownerSecret: stack.ownerSecret, ownerSecretState: 'set' }), macDir);
  return startAgent();
}

async function approved(ids: string[] = []): Promise<{ mac: MacCloudAgent; message: string }> {
  const mac = await deployed();
  const done = await mac.approve(ids);
  expect(done.ok).toBe(true);
  await until(() => !stack.host.hold, 5000, 'attested');
  return { mac, message: done.message };
}

/** The desktop restarts: a new session, with whatever the host now lists. */
async function restarted(): Promise<MacCloudAgent> {
  agent?.stop();
  const mac = await startAgent();
  await until(() => mac.status().role === 'owner' && !mac.status().hold, 5000, 'resumed');
  return mac;
}

const items = () => stack.host.store.vault().items;
const onHost = (id: string) => items().find((i) => i.id === id);
const revoked = (id: string, version: number) => stack.host.state.revoked.includes(`${id}@${version}`);
const clientOf = (a: MacCloudAgent) => (a as unknown as { client: CloudClient }).client;
const inOutbox = (a: MacCloudAgent) =>
  clientOf(a).state.ops.flatMap((o) => (o.op.kind === 'push' ? (o.op.payload.refs as { itemId: string }[]).map((r) => r.itemId) : [])).filter((id) => id.startsWith('connector:'));
const row = (a: MacCloudAgent, service: 'vercel' | 'supabase') => a.status().connections.rows[service];

/** A git checkout with an env file that names both tokens among other lines. */
function checkout(): string {
  const dir = mkdtempSync(join(tmpdir(), 'connections-checkout-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(join(dir, '.env'), `KEEP=1\nVERCEL_TOKEN=${vercel}\nDB_URL=https://x:${supabase}@db.example\nALSO=2\n`);
  return dir;
}

const sentEnv = async (dir: string) => {
  const found = await collectEnvFiles(dir, withheldConnectionTokens(macDir)!);
  return { text: Buffer.from(found.files[0]!.data, 'base64').toString(), left: found.left };
};

const WORKSPACE = 'a'.repeat(32);

/**
 * The mirror's env half over `dir`, as a host that takes every file answers it.
 * One object, as the running desktop keeps: each pass is past the scan interval.
 */
function envMirror(dir: string): (held?: boolean) => Promise<{ sent: unknown[]; error: string | null }> {
  let now = 0;
  const mirror = new MacMirrorEnv(() => macDir, () => (now += 60_000));
  return async (held = false) => {
    const sent: unknown[] = [];
    const error = await mirror.send(
      [{ workspaceId: WORKSPACE, project: 'alpha', title: 'w', checkout: dir, signature: 's', held }],
      async (command) => void sent.push(command),
      () => false,
    );
    return { sent, error };
  };
}

const mirrorEnv = (dir: string) => envMirror(dir)();

/** The cloud's copy of a file comes back, and the person says to write it. What is here then. */
async function handedBack(dir: string, path: string, cloud: string): Promise<string> {
  stageEnv(macDir, dir, WORKSPACE, [{ path, data: Buffer.from(cloud).toString('base64'), created: false }]);
  expect((await releaseEnv(macDir, dir, WORKSPACE)).refused).toEqual([]);
  return readFileSync(join(dir, path), 'utf8');
}

describe('S1: connected tokens are shared with a cloud that takes them', { timeout: 60_000 }, () => {
  it('does nothing for a host that does not list connections', async () => {
    hosts.listed = false;
    connected();
    setEnvVar({ key: 'VERCEL_COPY', value: vercel, scope: 'account' });
    const { mac } = await approved(['env::VERCEL_COPY']);
    await mac.syncSecrets();
    expect(items().map((i) => i.id)).toEqual(['env::VERCEL_COPY']);
    expect(mac.status().connections).toEqual({ listed: false, rows: {}, notice: false, title: '' });
    expect((await sentEnv(checkout())).left).toEqual([]);
    expect(withheldConnectionTokens(macDir)).toEqual([]);

    // What comes back is the file, token lines and all: changed, deleted, edited around and as JSON.
    const dir = checkout();
    writeFileSync(join(dir, '.env.json'), JSON.stringify({ token: vercel, on: false }));
    await mirrorEnv(dir);
    const edits = [
      `KEEP=1\nVERCEL_TOKEN=changed-there\nDB_URL=https://x:${supabase}@db.example\nALSO=2\n`,
      `KEEP=1\nDB_URL=https://x:${supabase}@db.example\nALSO=2\n`,
      `KEEP=1\nDB_URL=https://x:${supabase}@other.example\nALSO=2\n`,
      `KEEP=9\nDB_URL=https://x:${supabase}@other.example\nALSO=2\n`,
    ];
    for (const cloud of edits) expect(await handedBack(dir, '.env', cloud)).toBe(cloud);
    const json = JSON.stringify({ token: vercel, on: true });
    expect(await handedBack(dir, '.env.json', json)).toBe(json);
    // Unchanged there is nothing to ask about.
    expect(stageEnv(macDir, dir, WORKSPACE, [{ path: '.env', data: Buffer.from(edits[3]!).toString('base64'), created: false }])).toEqual([]);
  });

  it('keeps here only what was left out when the file went', async () => {
    connected();
    noteConnectionsListed(true, macDir);
    const dir = checkout();
    writeFileSync(join(dir, '.env.json'), JSON.stringify({ token: vercel }));
    const pass = envMirror(dir);
    await pass();
    // While the cloud leads, what goes is not what it runs on: nothing is taken off the note.
    writeFileSync(join(dir, '.env'), 'KEEP=1\nVERCEL_TOKEN=new-here\nDB_URL=local\nALSO=2\n');
    await pass(true);
    expect(await handedBack(dir, '.env', 'KEEP=3\nALSO=2\n')).toBe('KEEP=3\nALSO=2\nVERCEL_TOKEN=new-here\nDB_URL=local\n');
    // A file that never went up is not the cloud's to replace.
    stageEnv(macDir, dir, WORKSPACE, [{ path: '.env.json', data: Buffer.from('{}').toString('base64'), created: false }]);
    expect((await releaseEnv(macDir, dir, WORKSPACE)).refused).toEqual([{ path: '.env.json', why: 'yours could not be read, so it was kept' }]);
    dropEnv(macDir, WORKSPACE);
    // The hold ends and it goes whole (no token in it any more): then the cloud's copy is the file.
    await pass();
    expect(await handedBack(dir, '.env', 'ONLY=1\n')).toBe('ONLY=1\n');
  });

  it('records what it left out while the checkout is held, so approving keeps the line', async () => {
    connected();
    noteConnectionsListed(true, macDir);
    const dir = checkout();
    writeFileSync(join(dir, '.env'), `A=1\nVERCEL_TOKEN=${vercel}\nB=2\n`);
    const pass = envMirror(dir);
    await pass(true);
    // Released and unchanged: the same mirror has nothing new to send.
    await pass();
    expect(await handedBack(dir, '.env', 'A=1\nB=3\n')).toBe(`A=1\nB=3\nVERCEL_TOKEN=${vercel}\n`);
  });

  it('adds a name left out for the first time during a hold, and keeps the others', async () => {
    connected();
    noteConnectionsListed(true, macDir);
    const dir = checkout();
    writeFileSync(join(dir, '.env'), `A=1\nVERCEL_TOKEN=${vercel}\n`);
    const pass = envMirror(dir);
    await pass();
    writeFileSync(join(dir, '.env'), `A=1\nDB=${supabase}\n`);
    await pass(true);
    expect(sentWithout(macDir, WORKSPACE, '.env')).toEqual(['VERCEL_TOKEN', 'DB']);
    // The hold ends: one more send, and the note says what the file is now.
    expect((await pass()).sent).toHaveLength(1);
    expect(sentWithout(macDir, WORKSPACE, '.env')).toEqual(['DB']);
  });

  it('sends each as a connector item named for its CLI, which no launch is given', async () => {
    connected();
    const { mac } = await approved();
    await until(() => row(mac, 'vercel')?.state === 'shared' && row(mac, 'supabase')?.state === 'shared', 5000, 'shared');
    expect(items().map((i) => [i.id, i.name, i.kind, i.project, i.value, i.version])).toEqual([
      ['connector:vercel', 'VERCEL_TOKEN', 'connector', '', vercel, 1],
      ['connector:supabase', 'SUPABASE_ACCESS_TOKEN', 'connector', '', supabase, 1],
    ]);
    // Approve's sheet said so: no notice after it.
    expect(mac.status().connections.notice).toBe(false);
    const launch = releasableItems(items(), { project: store.repoA } as never, 'claude', new Set(), false);
    expect(launch).toEqual({ env: {}, withheld: [] });
    const elsewhere = `${stack.relayLog.join('\n')}\n${JSON.stringify(mac.status())}\n${JSON.stringify(clientOf(mac).state)}\n${JSON.stringify(mac.cloudSecrets())}`;
    expect(elsewhere).not.toContain(vercel);
    expect(elsewhere).not.toContain(supabase);
    expect(mac.cloudSecrets().map((s) => s.key)).toEqual(['Vercel connection (VERCEL_TOKEN)', 'Supabase connection (SUPABASE_ACCESS_TOKEN)']);
  });

  it('keeps one marked This Mac only out of the vault and the outbox, and takes it back when marked later', async () => {
    connected();
    setConnectionMacOnly('vercel', true);
    const { mac } = await approved();
    await mac.syncSecrets();
    expect(onHost('connector:vercel')).toBeUndefined();
    expect(inOutbox(mac)).toEqual([]);
    expect(row(mac, 'vercel')).toEqual({ state: 'mac-only' });

    await mac.connections.setMacOnly('supabase', true);
    await until(() => revoked('connector:supabase', 1) && !onHost('connector:supabase'), 5000, 'taken back');
    await mac.syncSecrets();
    expect(inOutbox(mac)).toEqual([]);

    // Off again: a newer version, since the first is revoked.
    await mac.connections.setMacOnly('supabase', false);
    await until(() => onHost('connector:supabase')?.value === supabase, 5000, 'sent again');
    expect(onHost('connector:supabase')!.version).toBeGreaterThan(1);
  });

  it('on a host approved earlier, sends nothing before Got it', async () => {
    connected();
    hosts.listed = false;
    await approved();
    hosts.listed = true;
    const mac = await restarted();
    await mac.syncSecrets();
    expect(items()).toEqual([]);
    expect(inOutbox(mac)).toEqual([]);
    expect(row(mac, 'vercel')).toEqual({ state: 'pending', reason: 'Waiting for Got it.' });
    expect(mac.status().connections.notice).toBe(true);
    expect([mac.connections.claimNotification(), mac.connections.claimNotification()]).toEqual([true, false]);
    // Held is still a connection: no copy of it goes another way meanwhile.
    expect((await sentEnv(checkout())).left.map((l) => l.key)).toEqual(['VERCEL_TOKEN', 'DB_URL']);
    expect(mac.status().connections.title).toBe('Your Vercel and Supabase connections will be shared with your cloud');

    mac.connections.ackNotice();
    await until(() => Boolean(onHost('connector:vercel') && onHost('connector:supabase')), 5000, 'sent after Got it');
    expect(mac.status().connections.notice).toBe(false);
  });

  it('holds one connected while the notice is showing until Got it too', async () => {
    const { mac } = await approved();
    await connectOptionalService({ id: 'vercel', token: vercel });
    await mac.syncSecrets();
    expect(mac.status().connections.notice).toBe(true);
    await connectOptionalService({ id: 'supabase', token: supabase });
    await mac.syncSecrets();
    expect(items()).toEqual([]);
    expect(inOutbox(mac)).toEqual([]);
    expect(row(mac, 'supabase')).toEqual({ state: 'pending', reason: 'Waiting for Got it.' });
    expect(mac.status().connections.title).toBe('Your Vercel and Supabase connections will be shared with your cloud');
    mac.connections.ackNotice();
    await until(() => Boolean(onHost('connector:vercel') && onHost('connector:supabase')), 5000, 'sent after Got it');
  });

  it('holds a token put in the place of one the person shared while the notice shows', async () => {
    const { mac } = await approved();
    await connectOptionalService({ id: 'vercel', token: vercel });
    await mac.syncSecrets();
    await mac.connections.share('vercel');
    await until(() => onHost('connector:vercel')?.value === vercel, 5000, 'the person chose this one');

    disconnectOptionalService('vercel');
    await until(() => !onHost('connector:vercel'), 5000, 'revoked');
    const next = `made-up-vercel-${canary()}`;
    await connectOptionalService({ id: 'vercel', token: next });
    await mac.syncSecrets();
    expect(onHost('connector:vercel')).toBeUndefined();
    expect(inOutbox(mac)).toEqual([]);
    expect(row(mac, 'vercel')).toEqual({ state: 'pending', reason: 'Waiting for Got it.' });
    expect(mac.status().connections.notice).toBe(true);
    mac.connections.ackNotice();
    await until(() => onHost('connector:vercel')?.value === next, 5000, 'sent after Got it');
  });

  it.each([
    ['marked This Mac only', () => setConnectionMacOnly('vercel', true)],
    ['waiting for Got it', () => {}],
  ])('takes back a key that holds a token %s, once the host takes connections', async (_what, choose) => {
    connected();
    setEnvVar({ key: 'VERCEL_COPY', value: `Bearer ${vercel}`, scope: 'account' });
    setEnvVar({ key: 'OTHER', value: 'plain', scope: 'account' });
    hosts.listed = false;
    await approved(['env::VERCEL_COPY', 'env::OTHER']);
    expect(items().map((i) => i.id).sort()).toEqual(['env::OTHER', 'env::VERCEL_COPY']);

    hosts.listed = true;
    choose();
    const mac = await restarted();
    await mac.syncSecrets();
    await until(() => !onHost('env::VERCEL_COPY'), 5000, 'taken back');
    expect(revoked('env::VERCEL_COPY', 1)).toBe(true);
    // The host never got the connection, so only the Mac could tell.
    expect(onHost('connector:vercel')).toBeUndefined();
    expect(onHost('env::OTHER')?.value).toBe('plain');
    expect(mac.candidates().find((c) => c.key === 'VERCEL_COPY')).toMatchObject({ pushed: false, leftOut: true });

    // Without the token in it, it goes again.
    setEnvVar({ key: 'VERCEL_COPY', value: 'rotated-away', scope: 'account' });
    await mac.syncSecrets();
    await until(() => onHost('env::VERCEL_COPY')?.value === 'rotated-away', 5000, 'sent again');
  });

  it('waits for Got it when the approval had no connection to show', async () => {
    const { mac } = await approved();
    await connectOptionalService({ id: 'vercel', token: vercel });
    await mac.syncSecrets();
    expect(items()).toEqual([]);
    expect(mac.status().connections).toMatchObject({ notice: true, title: 'Your Vercel connection will be shared with your cloud' });
    mac.connections.ackNotice();
    await until(() => onHost('connector:vercel')?.value === vercel, 5000, 'sent after Got it');
  });

  it('sends on Connect, sends a new token as a newer version, and revokes on Disconnect', async () => {
    const { mac } = await approved();
    mac.connections.ackNotice();
    await connectOptionalService({ id: 'vercel', token: vercel });
    await until(() => onHost('connector:vercel')?.value === vercel, 5000, 'sent on connect');

    const next = `made-up-vercel-${canary()}`;
    await connectOptionalService({ id: 'vercel', token: next });
    await until(() => onHost('connector:vercel')?.value === next, 5000, 'new token');
    expect(onHost('connector:vercel')!.version).toBe(2);

    disconnectOptionalService('vercel');
    await until(() => revoked('connector:vercel', 2) && !onHost('connector:vercel'), 5000, 'revoked');
    await mac.syncSecrets();
    expect(onHost('connector:vercel')).toBeUndefined();
    expect(mac.status().connections.rows).toEqual({});
  });

  it('keeps one the person removed from their cloud out until Share', async () => {
    connected();
    const { mac } = await approved();
    await until(() => Boolean(onHost('connector:vercel')), 5000, 'sent');
    await mac.revoke('connector:vercel', 1);
    await until(() => !onHost('connector:vercel'), 5000, 'removed');
    await mac.syncSecrets();
    expect(onHost('connector:vercel')).toBeUndefined();
    expect(row(mac, 'vercel')).toEqual({ state: 'not-shared', reason: 'You removed it.' });

    await mac.connections.share('vercel');
    await until(() => onHost('connector:vercel')?.value === vercel, 5000, 'shared again');
    await until(() => row(mac, 'vercel')?.state === 'shared', 5000, 'row');
  });

  it('keeps out one removed on the phone', async () => {
    connected();
    const { mac } = await approved();
    const phone = await addPhone(stack, clientOf(mac));
    closers.push(() => phone.close());
    await until(() => Boolean(onHost('connector:supabase')), 5000, 'sent');
    const { revokeSecret } = await import('./client/client-flows.js');
    await revokeSecret(phone, 'connector:supabase', 1);
    await until(() => !onHost('connector:supabase'), 5000, 'removed');
    const after = await restarted();
    await after.syncSecrets();
    expect(onHost('connector:supabase')).toBeUndefined();
    expect(row(after, 'supabase')).toMatchObject({ state: 'not-shared' });
  });

  it('shares nothing while the choices file cannot be read, and sends no raw copy either', async () => {
    connected();
    writeFileSync(connectorCloudChoicesPath(), '{"macOnly": "vercel"}');
    const { mac } = await approved();
    await mac.syncSecrets();
    expect(items()).toEqual([]);
    expect(inOutbox(mac)).toEqual([]);
    expect(sharedConnectionToken('supabase', macDir)).toBeNull();
    const env = await sentEnv(checkout());
    expect(env.text).toBe('KEEP=1\nALSO=2\n');
  });

  it('leaves a shared token out of env files and Settings → Environment keys, and only then', async () => {
    connected();
    setEnvVar({ key: 'VERCEL_COPY', value: vercel, scope: 'account' });
    setEnvVar({ key: 'OTHER', value: 'plain', scope: 'account' });
    const { mac, message } = await approved(['env::VERCEL_COPY', 'env::OTHER']);
    expect(items().map((i) => i.id).sort()).toEqual(['connector:supabase', 'connector:vercel', 'env::OTHER']);
    expect(message).toContain('Left out (connected token): VERCEL_COPY.');
    expect(mac.candidates().find((c) => c.key === 'VERCEL_COPY')).toMatchObject({ leftOut: true, connection: true });
    expect((await mac.addToCloud(['env::VERCEL_COPY'])).refused).toMatchObject([{ id: 'env::VERCEL_COPY' }]);

    const dir = checkout();
    const env = await sentEnv(dir);
    expect(env.text).toBe('KEEP=1\nALSO=2\n');
    expect(env.left).toEqual([
      { file: '.env', key: 'VERCEL_TOKEN', why: 'connection' },
      { file: '.env', key: 'DB_URL', why: 'connection' },
    ]);
    // Coming back, the lines that never went up stay.
    expect(await writeReturnedEnvFile(dir, '.env', Buffer.from('KEEP=3\n'), [vercel, supabase], ['VERCEL_TOKEN', 'DB_URL'])).toEqual({ ok: true });
    expect((await sentEnv(dir)).left).toHaveLength(2);

  });

  it.each([
    ['marked This Mac only', async (mac: MacCloudAgent) => mac.connections.setMacOnly('vercel', true)],
    ['removed from the cloud', async (mac: MacCloudAgent) => void (await mac.revoke('connector:vercel', 1))],
    ['disconnected', async () => void disconnectOptionalService('vercel')],
  ])('sends no copy of a token %s, in an env file or a key', async (_what, stop) => {
    connected();
    setEnvVar({ key: 'VERCEL_COPY', value: vercel, scope: 'account' });
    const { mac } = await approved(['env::VERCEL_COPY']);
    await until(() => Boolean(onHost('connector:vercel')), 5000, 'sent');
    await stop(mac);
    await until(() => !onHost('connector:vercel'), 5000, 'taken back');
    await mac.syncSecrets();
    expect((await sentEnv(checkout())).left.map((l) => l.key)).toEqual(['VERCEL_TOKEN', 'DB_URL']);
    expect((await mac.addToCloud(['env::VERCEL_COPY'])).refused).toMatchObject([{ id: 'env::VERCEL_COPY' }]);
    expect(items().map((i) => i.value)).not.toContain(vercel);
  });

  // 3
  it('still stars a replaced or disconnected token after a restart', async () => {
    hostHere();
    connected();
    noteConnectionsListed(true, macDir);
    const next = `made-up-vercel-${canary()}`;
    await connectOptionalService({ id: 'vercel', token: next });
    disconnectOptionalService('supabase');
    expect(loadSecretVault().retiredConnectionTokens).toEqual([vercel, supabase]);
    // A new process: nothing read before it is left in memory.
    vi.resetModules();
    const restartedTokens = await import('./connection-tokens.js');
    expect(restartedTokens.withheldConnectionTokens(macDir)!.sort()).toEqual([next, supabase, vercel].sort());
  });

  it('keeps no replaced token with no cloud host, and drops those it kept when the host goes', async () => {
    connected();
    disconnectOptionalService('supabase');
    expect(loadSecretVault().retiredConnectionTokens).toBeUndefined();

    hostHere();
    disconnectOptionalService('vercel');
    expect(loadSecretVault().retiredConnectionTokens).toEqual([vercel]);
    updateMacCloudState((s) => ({ ...s, relay: undefined }), macDir);
    // Any later save drops them, whatever removed the host.
    saveAppSettings(loadAppSettings());
    expect(loadSecretVault().retiredConnectionTokens).toBeUndefined();
  });

  // 4
  it('takes a connection back and removes one while the choices file cannot be read', async () => {
    connected();
    const { mac } = await approved();
    await until(() => Boolean(onHost('connector:vercel') && onHost('connector:supabase')), 5000, 'sent');
    writeFileSync(connectorCloudChoicesPath(), '{"macOnly": "vercel"}');

    disconnectOptionalService('vercel');
    await until(() => revoked('connector:vercel', 1) && !onHost('connector:vercel'), 5000, 'revoked on Disconnect');
    await mac.revoke('connector:supabase', 1);
    await until(() => !onHost('connector:supabase'), 5000, 'removed');

    // Repaired: the removal is counted from the log, and it stays out.
    rmSync(connectorCloudChoicesPath());
    await mac.syncSecrets();
    expect(onHost('connector:supabase')).toBeUndefined();
    expect(row(mac, 'supabase')).toMatchObject({ state: 'not-shared' });
  });

  it('sends nothing it cannot check while the settings cannot be read', async () => {
    connected();
    noteConnectionsListed(true, macDir);
    const dir = checkout();
    writeFileSync(appSettingsPath(), '{not json');
    expect(withheldConnectionTokens(macDir)).toBeNull();
    expect(await mirrorEnv(dir)).toEqual({ sent: [], error: CONNECTIONS_UNREADABLE });
  });

  it('stars a connected token in copied chats, and starts over a session the host holds unstarred', async () => {
    connected();
    const { mac } = await approveAsOwner(stack);
    closers.push(() => mac.close());
    const env = mirrorMac(() => mac);
    closers.push(() => env.close());
    const chat = env.chat(env.project('alpha'), { title: `deploy ${vercel}`, sessionId: '11111111-1111-4111-8111-111111111111', messages: [userMessage(`use ${vercel}`), agentMessage(`and ${supabase}`)] });
    env.writeSession(chat, [{ type: 'user', text: `export VERCEL_TOKEN=${vercel}` }]);
    const sessionText = () => env.sent.flatMap((c) => (c.cmd === 'chunk' ? [Buffer.from(c.data, 'base64').toString()] : [])).join('');

    await env.pass();
    expect(sessionText()).toContain(vercel);

    // The host is upgraded: what is copied is looked at again.
    env.sent.length = 0;
    noteConnectionsListed(true, env.settingsDir);
    await env.mirror.changed();
    await env.pass();
    const all = `${JSON.stringify(env.sent)}\n${sessionText()}`;
    expect(env.sent.some((c) => c.cmd === 'reset-session')).toBe(true);
    expect(sessionText()).toContain(`export VERCEL_TOKEN=${'*'.repeat(vercel.length)}`);
    expect(all).not.toContain(vercel);
    expect(all).not.toContain(supabase);
  });

  it('copies no chat while the settings cannot be read', async () => {
    connected();
    const { mac } = await approveAsOwner(stack);
    closers.push(() => mac.close());
    const env = mirrorMac(() => mac);
    closers.push(() => env.close());
    env.chat(env.project('alpha'), { title: `deploy ${vercel}`, messages: [userMessage(`use ${vercel}`)] });
    noteConnectionsListed(true, env.settingsDir);
    writeFileSync(appSettingsPath(), '{not json');
    await expect(env.pass()).rejects.toThrow(CONNECTIONS_UNREADABLE);
    expect(env.sent).toEqual([]);
  });

  it('gives the Mac its own bytes back from the cloud’s session, starred or not', () => {
    connected();
    const mine = Buffer.from(`one ${vercel}\n`);
    const added = 'two\n';
    for (const theirs of [`one ${'*'.repeat(vercel.length)}\n${added}`, `one ${vercel}\n${added}`]) {
      expect(unstar(mine, Buffer.from(theirs), true).toString()).toBe(`one ${vercel}\n${added}`);
    }
  });
});
