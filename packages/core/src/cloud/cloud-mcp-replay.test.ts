import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isolatedStore } from '../agents/registered-mcp-fixtures.js';
import { saveEnvironmentPatch } from '../store/env-vars.js';
import { listMcpServers, saveMcpServer, setMcpServerMacOnly } from '../store/mcp-servers.js';
import type { CloudClient } from './client/cloud-client.js';
import { MacCloudAgent } from './mac-agent.js';
import { updateMacCloudState } from './mac-state.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';

/**
 * M1 (docs/system/self-hosted-cloud.md §23.4) for a push that waited in the
 * outbox: the server's address is judged when the push is sent, however it got
 * sent, not only when it was queued.
 */

/** What `moving.example.com` resolves to; an `EAI_…` value is a failed lookup. */
const dns = vi.hoisted(() => ({ moving: '93.184.216.34' }));
vi.mock('node:dns', async (original) => {
  const real = await original<typeof import('node:dns')>();
  const lookup = (host: string, options: never, callback: (e: Error | null, a: unknown) => void) => {
    if (host !== 'moving.example.com') return real.lookup(host, options, callback as never);
    if (dns.moving.startsWith('E')) return callback(Object.assign(new Error(`getaddrinfo ${dns.moving} ${host}`), { code: dns.moving }), []);
    callback(null, [{ address: dns.moving, family: 4 }]);
  };
  return { ...real, default: { ...real, lookup }, lookup };
});

describe('M1: a queued push', { timeout: 60_000 }, () => {
  let store: ReturnType<typeof isolatedStore>;
  let stack: CloudStack;
  let macDir: string;
  const agents: MacCloudAgent[] = [];
  const prevEnv = { ...process.env };

  beforeEach(() => {
    dns.moving = '93.184.216.34';
    store = isolatedStore();
    macDir = join(store.dataDir, 'cloud');
    mkdirSync(macDir, { recursive: true });
    process.env.SIDEBOARD_APP_DATA = store.dataDir;
    process.env.SIDEBOARD_SECRET_VAULT = 'plain';
  });

  afterEach(async () => {
    for (const a of agents.splice(0)) a.stop();
    await stack?.close();
    for (const key of ['SIDEBOARD_APP_DATA', 'SIDEBOARD_SECRET_VAULT']) {
      if (prevEnv[key] === undefined) delete process.env[key];
      else process.env[key] = prevEnv[key];
    }
    store.cleanup();
  });

  async function agent() {
    const a = new MacCloudAgent({ relayUrl: stack.relayUrl, accountToken: stack.macToken, dir: macDir });
    agents.push(a);
    await a.start();
    return a;
  }
  const clientOf = (a: MacCloudAgent) => (a as unknown as { client: CloudClient }).client;
  const vaulted = () => stack.host.store.vault().items.map((i) => i.name).sort();
  const queued = (a: MacCloudAgent) => clientOf(a).state.ops.filter((o) => o.op.kind === 'push').length;

  /** An approved Mac whose push of `ids` was queued (and marked sent) but never reached the host, then the name went private. */
  async function queuePush(withKey: boolean) {
    saveMcpServer({ name: 'moving', scope: { kind: 'all' }, transport: 'http', url: 'https://moving.example.com/mcp', headers: [{ key: 'x-api-key', value: canary() }] });
    if (withKey) saveEnvironmentPatch({ REGISTRY_API_KEY: canary() });
    stack = await startCloudStack();
    const s = stack;
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: s.deviceId, relayUrl: s.relayUrl, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), macDir);
    const mac = await agent();
    const id = listMcpServers()[0]!.id;
    // Kept here through the approval (servers are shared by default, §23), so the push below is its first.
    setMcpServerMacOnly(id, true);
    expect((await mac.approve([])).ok).toBe(true);
    setMcpServerMacOnly(id, false);
    const ids = [`mcp:${id}`, ...(withKey ? [mac.candidates().find((c) => c.key === 'REGISTRY_API_KEY')!.id] : [])];
    clientOf(mac).onTransmit = (_id, phase) => {
      if (phase === 'saved') throw new Error('lost before the write');
    };
    await expect(mac.addToCloud(ids)).rejects.toThrow('lost before the write');
    clientOf(mac).onTransmit = undefined;
    expect([queued(mac), vaulted()]).toEqual([1, []]);
    dns.moving = '10.20.30.40';
    return mac;
  }

  it('settled by the next sync sends the key and not the server that went private', async () => {
    const mac = await queuePush(true);
    await mac.syncSecrets();
    await until(() => queued(mac) === 0, 10_000, 'settled');
    expect(vaulted()).toEqual(['REGISTRY_API_KEY']);
    expect(mac.candidates().some((c) => c.kind === 'mcp')).toBe(false);
  });

  it('does not send a server whose lookup fails, private before or not, and sends it once it resolves publicly', async () => {
    const mac = await queuePush(true);
    await mac.syncSecrets();
    expect(vaulted()).toEqual(['REGISTRY_API_KEY']);
    // The private answer is followed by a resolver that does not answer.
    dns.moving = 'EAI_AGAIN';
    await mac.syncSecrets();
    expect(vaulted()).toEqual(['REGISTRY_API_KEY']);
    dns.moving = '93.184.216.34';
    await mac.syncSecrets();
    expect(vaulted()).toEqual(['REGISTRY_API_KEY', 'moving']);
  });

  it('chosen while its name does not resolve, waits and goes when it does', async () => {
    saveMcpServer({ name: 'moving', scope: { kind: 'all' }, transport: 'http', url: 'https://moving.example.com/mcp', headers: [{ key: 'x-api-key', value: canary() }] });
    stack = await startCloudStack();
    const s = stack;
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: s.deviceId, relayUrl: s.relayUrl, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), macDir);
    const mac = await agent();
    dns.moving = 'EAI_AGAIN';
    const approved = await mac.approve([`mcp:${listMcpServers()[0]!.id}`]);
    expect(approved).toMatchObject({ ok: true, message: expect.stringMatching(/did not resolve/) });
    expect(vaulted()).toEqual([]);
    dns.moving = '93.184.216.34';
    // No new choice and no call: the Mac tries again by itself.
    await until(() => vaulted().includes('moving'), 20_000, 'sent once it resolves');
  });

  it('replayed at reconnect, after a restart, does not send it either', async () => {
    const first = await queuePush(false);
    first.stop();
    const mac = await agent();
    await until(() => queued(mac) === 0, 15_000, 'settled');
    expect(vaulted()).toEqual([]);
  });
});
