import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isolatedStore } from '../agents/registered-mcp-fixtures.js';
import { loadAppSettings, saveAppSettings } from '../store/app-settings.js';
import { listMcpServers, saveMcpServer } from '../store/mcp-servers.js';
import { pushSecrets, type PushItem } from './client/client-flows.js';
import { MacCloudAgent } from './mac-agent.js';
import { checkCloudMcpAddresses, cloudMcpRef, cloudMcpServers, prepareCloudMcpGrant, resolveCloudMcpRef } from './mac-mcp.js';
import { updateMacCloudState } from './mac-state.js';
import { exemptMcpHostsForTests, localMcpItemReason, localMcpUrlReason, publicLookup, publicOnlyFetch } from './mcp-address.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { audits, launchOn, serverItem, wireWorkspaces } from './testing/mcp-env.js';
import { agentRpc, startMcpUpstream, type McpUpstream } from './testing/mcp-upstream.js';

/**
 * Slice M1 (docs/system/self-hosted-cloud.md §23.4): an MCP server at a
 * localhost or private-network address is reachable only from the Mac. The Mac
 * never pushes one, and the cloud host refuses one, at push, from its vault,
 * and at the address a connection resolves to.
 */

// `*.example.com` MCP names answer publicly, so the Mac's lookup does not depend on the network.
vi.mock('node:dns', async (original) => {
  const real = await original<typeof import('node:dns')>();
  const lookup = (host: string, options: never, callback: (e: null, a: unknown) => void) =>
    host.endsWith('.example.com') ? callback(null, [{ address: '93.184.216.34', family: 4 }]) : real.lookup(host, options, callback as never);
  return { ...real, default: { ...real, lookup }, lookup };
});

/** Every spelling here names this machine or a private network. */
const LOCAL = [
  'http://localhost:3000/mcp',
  'http://LOCALHOST./mcp',
  'http://api.localhost/mcp',
  'http://127.0.0.1:8080/mcp',
  'http://127.1/mcp',
  'http://2130706433/mcp',
  'http://0.0.0.0:9000/mcp',
  'http://[::1]:9000/mcp',
  'http://[::ffff:127.0.0.1]/mcp',
  'http://10.0.0.5/mcp',
  'http://172.16.4.1/mcp',
  'http://192.168.1.20:8000/mcp',
  'http://169.254.169.254/latest',
  'http://100.100.100.100/mcp',
  'http://[fdaa::3]/mcp',
  'http://[fe80::1]/mcp',
  'http://nas/mcp',
  'http://printer.local/mcp',
  'https://db.internal/mcp',
  'https://box.home.arpa/mcp',
  'https://files.lan/mcp',
];
const PUBLIC = ['https://mcp.linear.app/sse', 'https://8.8.8.8/mcp', 'https://[2606:4700:4700::1111]/mcp', 'http://example.com/mcp', 'https://internal.example.com/mcp'];

// The suites' upstreams are exempted on loopback (testing/mcp-upstream.ts); these tests judge addresses as production does.
beforeEach(() => exemptMcpHostsForTests([]));
afterEach(() => exemptMcpHostsForTests(['127.0.0.1']));

describe('M1: which addresses a cloud host can use', () => {
  it('refuses localhost and private-network addresses in every spelling, and allows public ones', () => {
    for (const url of LOCAL) expect(localMcpUrlReason(url), url).toMatch(/localhost or private-network/);
    for (const url of PUBLIC) expect(localMcpUrlReason(url), url).toBeNull();
    expect(localMcpUrlReason('file:///etc/passwd')).toBe('not an http URL');
    expect(localMcpUrlReason('nonsense')).toBe('not a URL');
  });

  it('judges a grant’s sign-in endpoints too', () => {
    const value = { v: 1 as const, serverId: 's', name: 's', url: 'https://mcp.example.com/mcp' };
    const grant = { authorizationServerUrl: 'https://auth.example.com', metadata: { token_endpoint: 'http://127.0.0.1:1/token' } };
    expect(localMcpItemReason(value)).toBeNull();
    expect(localMcpItemReason({ ...value, grant: grant as never })).toBe('its sign-in endpoint is a localhost or private-network address');
  });

  it('refuses a name that resolves to a private address when the connection is made', async () => {
    const err = await new Promise<Error | null>((resolve) => publicLookup('localhost', { all: true }, (e) => resolve(e)));
    expect(err?.message).toMatch(/localhost is a name for a private address/);
  });

  it.each(['600 Weird', '101 Switching Protocols\r\nupgrade: x\r\nconnection: upgrade'])('rejects an answer no Response can hold (%s) instead of throwing outside the request', async (status) => {
    exemptMcpHostsForTests(['127.0.0.1']);
    const server = createTcpServer((socket) => void socket.once('data', () => socket.end(`HTTP/1.1 ${status}\r\ncontent-length: 0\r\n\r\n`)));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      await expect(publicOnlyFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, { signal: AbortSignal.timeout(3000) })).rejects.toThrow(/answered with/);
    } finally {
      server.close();
    }
  });

  it('connects to no refused address, and returns a redirect without following it', async () => {
    let hits = 0;
    const server = createServer((_req, res) => {
      hits += 1;
      res.writeHead(302, { location: 'http://169.254.169.254/latest' }).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    try {
      await expect(publicOnlyFetch(url, { method: 'POST', body: '{}' })).rejects.toThrow(/does not connect/);
      expect(hits).toBe(0);
      exemptMcpHostsForTests(['127.0.0.1']);
      const res = await publicOnlyFetch(url, { method: 'POST', body: '{}' });
      expect([res.status, res.headers.get('location'), hits]).toEqual([302, 'http://169.254.169.254/latest', 1]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

let stack: CloudStack | null = null;
const closers: (() => Promise<void> | void)[] = [];
async function closeAll(): Promise<void> {
  for (const close of closers.splice(0).reverse()) await close();
  await stack?.close();
  stack = null;
}

describe('M1: the Mac never pushes a local server', { timeout: 30_000 }, () => {
  let store: ReturnType<typeof isolatedStore>;
  let macDir: string;
  const prevEnv = { ...process.env };

  beforeEach(() => {
    store = isolatedStore();
    macDir = join(store.dataDir, 'cloud');
    mkdirSync(macDir, { recursive: true });
    process.env.SIDEBOARD_APP_DATA = store.dataDir;
    process.env.SIDEBOARD_SECRET_VAULT = 'plain';
    const settings = loadAppSettings();
    saveAppSettings({ ...settings, advanced: { ...settings.advanced, cloudWorkspacesPreview: true } });
  });

  afterEach(async () => {
    await closeAll();
    for (const key of ['SIDEBOARD_APP_DATA', 'SIDEBOARD_SECRET_VAULT']) {
      if (prevEnv[key] === undefined) delete process.env[key];
      else process.env[key] = prevEnv[key];
    }
    store.cleanup();
  });

  const add = (name: string, url: string) => saveMcpServer({ name, scope: { kind: 'all' }, transport: 'http', url, headers: [{ key: 'x-api-key', value: canary() }] });
  const id = (name: string) => `mcp:${listMcpServers().find((s) => s.name === name)!.id}`;

  it('offers, signs in for, resolves and pushes only the public server', async () => {
    add('public', 'https://mcp.example.com/mcp');
    add('loopback', 'http://localhost:4000/mcp');
    add('lan', 'http://192.168.1.20/mcp');
    add('v6', 'http://[::1]:4000/mcp');
    stack = await startCloudStack();
    const s = stack;
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: s.deviceId, relayUrl: s.relayUrl, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), macDir);
    const opened: string[] = [];
    const agent = new MacCloudAgent({ relayUrl: s.relayUrl, accountToken: s.macToken, dir: macDir, openUrl: (url) => void opened.push(url) });
    closers.push(() => agent.stop());
    await agent.start();
    expect(agent.candidates().filter((c) => c.kind === 'mcp').map((c) => c.key)).toEqual(['public']);
    // Asked for all four, as a stale or hand-made request would.
    const all = ['public', 'loopback', 'lan', 'v6'].map(id);
    expect((await agent.approve(all)).ok).toBe(true);
    expect((await agent.addToCloud(all)).refused).toEqual([]);
    await agent.syncSecrets();
    expect(s.host.store.vault().items.map((i) => i.name)).toEqual(['public']);

    for (const name of ['loopback', 'lan', 'v6']) {
      const record = listMcpServers().find((x) => x.name === name)!;
      await expect(prepareCloudMcpGrant(record.id, { openUrl: (url) => void opened.push(url) }, macDir)).rejects.toThrow(/stays on this Mac/);
      // A reference queued before the address was judged no longer resolves.
      expect(resolveCloudMcpRef(cloudMcpRef(record, macDir, undefined)!, 1, macDir)).toBeNull();
    }
    expect(opened).toEqual([]);

    // Edited to a local address after it was pushed: the new address never goes up.
    const pushed = listMcpServers().find((x) => x.name === 'public')!;
    saveMcpServer({ id: pushed.id, name: 'public', scope: { kind: 'all' }, transport: 'http', url: 'http://10.0.0.5/mcp', headers: [{ key: 'x-api-key' }] });
    expect(await agent.syncSecrets()).toEqual([]);
    expect(JSON.stringify(s.host.store.vault())).not.toContain('10.0.0.5');
  });

  it('keeps a server whose name resolves to a private address here (a tailnet or split-horizon name)', async () => {
    add('tailnet', 'https://tool.corp.example.com/mcp');
    add('public', 'https://mcp.example.com/mcp');
    expect(await checkCloudMcpAddresses(async (url) => (url.includes('corp.') ? 'private' : 'public'))).toEqual(['tailnet']);
    expect(cloudMcpServers().map((s) => s.name)).toEqual(['public']);
    expect(await checkCloudMcpAddresses(async () => 'public')).toEqual([]);
    expect(cloudMcpServers().map((s) => s.name).sort()).toEqual(['public', 'tailnet']);
  });
});

describe('M1: the cloud host refuses a local server', { timeout: 30_000 }, () => {
  const uppers: McpUpstream[] = [];
  afterEach(async () => {
    await closeAll();
    for (const u of uppers.splice(0)) await u.close();
  });

  async function host() {
    stack = await startCloudStack();
    const s = stack;
    const { mac, result } = await approveAsOwner(s);
    expect(result.ok).toBe(true);
    await until(() => !s.host.hold, 5000, 'attested');
    return { s, mac };
  }

  it('refuses one at push, whatever the client sends', async () => {
    const { s, mac } = await host();
    const items: PushItem[] = [
      serverItem('srv-loop', '/repo/a', 'http://127.0.0.1:4000/mcp', canary()),
      serverItem('srv-lan', '/repo/a', 'http://192.168.1.20/mcp', canary()),
      serverItem('srv-ok', '/repo/a', 'https://mcp.example.com/mcp', canary()),
    ];
    const pushed = await pushSecrets(mac, items);
    expect(pushed.stored).toEqual(['mcp:srv-ok']);
    expect(pushed.refused.map((r) => r.id)).toEqual(['mcp:srv-loop', 'mcp:srv-lan']);
    expect(pushed.refused[0]!.reason).toMatch(/localhost or private-network address/);
    expect(s.host.store.vault().items.map((i) => i.id)).toEqual(['mcp:srv-ok']);
  });

  it('refuses one already in its vault: not launched with, not reachable, not called, and audited', async () => {
    const key = canary();
    const up = await startMcpUpstream({ key });
    uppers.push(up);
    const { s, mac } = await host();
    expect((await pushSecrets(mac, [serverItem('srv-old', '/repo/a', 'https://mcp.example.com/mcp', key)])).stored).toEqual(['mcp:srv-old']);
    // As a host that predates M1 stored it.
    const vault = s.host.store.vault();
    s.host.store.saveVault({ ...vault, items: vault.items.map((i) => (i.id === 'mcp:srv-old' ? { ...i, value: serverItem('srv-old', '/repo/a', up.url, key).value } : i)) });

    const wired = await wireWorkspaces(s);
    closers.push(wired.close);
    const a = await wired.add({ workspaceId: 'ws_alpha001', project: '/repo/a' });
    const launch = await launchOn({ workspaces: wired.workspaces, stack: s }, a);
    expect(launch.servers).toEqual([]);
    expect(s.host.mcpBroker.backend.list()).toEqual([]);
    expect(up.keys).toEqual([]);
    expect(up.calls).toEqual([]);
    const refused = audits(s, 'mcp-server-refused');
    expect(refused).toHaveLength(1);
    expect(refused[0]!.data).toMatchObject({ id: 'mcp:srv-old', reason: 'its address is a localhost or private-network address' });
    // With no server there is no bearer; a request for it gets nothing.
    expect((await agentRpc(a.origin, 'srv-old', launch.bearer, 'tools/list')).status).toBe(401);
  });
});
