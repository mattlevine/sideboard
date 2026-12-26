import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { browserApproves, isolatedStore, patchSignIn, startOAuthUpstream } from '../agents/registered-mcp-fixtures.js';
import { connectMcpServer, disconnectMcpServer, mcpServerAccessToken } from '../integrations/mcp-server-oauth.js';
import type { McpHttpHandle } from '../mcp/http/http-server.js';
import { listMcpServers, mcpServersPath, removeMcpServer, saveMcpServer, setMcpServerEnabled, setMcpServerMacOnly, type McpServerRecord } from '../store/mcp-servers.js';
import { revokeSecret, setMcpPolicy } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { withheldMcpReason } from './github/credentials.js';
import { MacCloudAgent } from './mac-agent.js';
import { readMacCloudState, updateMacCloudState } from './mac-state.js';
import { mcpItemId } from './mcp-item.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone } from './testing/flows.js';
import { askOf, cardFor, launchOn, present, signAnswer, wireWorkspaces } from './testing/mcp-env.js';
import { agentRpc, startMcpUpstream, type McpUpstream } from './testing/mcp-upstream.js';

/**
 * M2 (docs/system/self-hosted-cloud.md §23): the person's MCP servers are
 * shared with their cloud by default, with This Mac only to keep one here.
 */

let store: ReturnType<typeof isolatedStore>;
let macDir: string;
let stack: CloudStack;
let oauthUp: McpHttpHandle | null = null;
let agent: MacCloudAgent | null = null;
const closers: (() => Promise<unknown>)[] = [];
const prevEnv = { ...process.env };
/** Sign-in pages the cloud's sign-ins opened, and what the person does in the browser. */
let opened: string[] = [];
let browser: (url: string) => Promise<void>;

beforeEach(async () => {
  store = isolatedStore();
  macDir = join(store.dataDir, 'cloud');
  mkdirSync(macDir, { recursive: true });
  process.env.SIDEBOARD_APP_DATA = store.dataDir;
  process.env.SIDEBOARD_SECRET_VAULT = 'plain';
  opened = [];
  browser = (url) => browserApproves(oauthUp!, url);
  stack = await startCloudStack();
});

afterEach(async () => {
  agent?.stop();
  agent = null;
  for (const close of closers.splice(0)) await close();
  await oauthUp?.close();
  oauthUp = null;
  await stack.close();
  for (const key of ['SIDEBOARD_APP_DATA', 'SIDEBOARD_SECRET_VAULT']) {
    if (prevEnv[key] === undefined) delete process.env[key];
    else process.env[key] = prevEnv[key];
  }
  store.cleanup();
});

async function startAgent(): Promise<MacCloudAgent> {
  agent = new MacCloudAgent({
    relayUrl: stack.relayUrl,
    accountToken: stack.macToken,
    dir: macDir,
    mcpSignIn: { clientMetadataUrl: null, callbackPort: 0 },
    openUrl: async (url) => {
      opened.push(url);
      await browser(url);
    },
  });
  await agent.start();
  return agent;
}

/** A deployed host and the desktop's agent, waiting for Approve. */
async function deployed(): Promise<MacCloudAgent> {
  updateMacCloudState((s) => ({ ...s, relay: { deviceId: stack.deviceId, relayUrl: stack.relayUrl, origin: stack.origin }, execKey: stack.execKey(), ownerSecret: stack.ownerSecret, ownerSecretState: 'set' }), macDir);
  return startAgent();
}

async function approved(): Promise<MacCloudAgent> {
  const mac = await deployed();
  expect((await mac.approve([])).ok).toBe(true);
  await until(() => !stack.host.hold, 5000, 'attested');
  return mac;
}

const server = (name: string): McpServerRecord => listMcpServers().find((s) => s.name === name)!;
const onHost = (name: string) => stack.host.store.vault().items.find((i) => i.name === name);
const hostGrants = () => Object.keys(stack.host.store.vault().mcp?.grants ?? {});
const clientOf = (a: MacCloudAgent) => (a as unknown as { client: CloudClient }).client;
const inOutbox = (a: MacCloudAgent, name: string) => {
  const id = mcpItemId(server(name)?.id ?? '');
  const refs = clientOf(a).state.ops.flatMap((o) => (o.op.kind === 'push' ? (o.op.payload.refs as { itemId: string }[]) : []));
  return refs.some((r) => r.itemId === id);
};
const row = (a: MacCloudAgent, name: string) => a.status().mcpShare.servers[server(name).id];

async function upstream(name = 'issues'): Promise<{ up: McpUpstream; key: string }> {
  const key = canary();
  const up = await startMcpUpstream({ key, name });
  closers.push(() => up.close());
  return { up, key };
}
const add = (name: string, url: string, key: string) => saveMcpServer({ name, scope: { kind: 'all' }, transport: 'http', url, headers: [{ key: 'x-api-key', value: key }] });

const edit = (name: string, url: string, key?: string) => saveMcpServer({ id: server(name).id, name, scope: { kind: 'all' }, transport: 'http', url, headers: [{ key: 'x-api-key', ...(key ? { value: key } : {}) }] });

async function oauthServer(name = 'docs', connect = true): Promise<McpHttpHandle> {
  const h = (oauthUp = await startOAuthUpstream());
  saveMcpServer({ name, scope: { kind: 'all' }, transport: 'http', url: h.mcpUrl });
  if (connect) await connectMcpServer(server(name).id, { clientMetadataUrl: null, callbackPort: 0, openUrl: (url) => browserApproves(h, url) });
  return h;
}

/** An agent in a cloud workspace of repo A. */
async function workspace() {
  const wired = await wireWorkspaces(stack);
  closers.push(wired.close);
  const machine = await wired.add({ workspaceId: 'ws_alpha001', project: store.repoA });
  const launch = () => launchOn({ workspaces: wired.workspaces, stack }, machine);
  return { origin: machine.origin, launch };
}

const initialize = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agent', version: '0' } };

describe('M2: MCP servers are shared with the cloud', { timeout: 60_000 }, () => {
  it('a server connected later is callable from a cloud workspace with no setting changed, and a destructive tool still asks', async () => {
    const mac = await approved();
    const phone = await addPhone(stack, clientOf(mac));
    const { up, key } = await upstream();
    add('issues', up.url, key);
    await until(() => Boolean(onHost('issues')), 10_000, 'shared');
    await until(() => row(mac, 'issues')!.state === 'shared', 5000, 'row');

    const ws = await workspace();
    const run = await ws.launch();
    expect(run.servers.map((s) => s.name)).toEqual(['issues']);
    const id = server('issues').id;
    expect((await agentRpc(ws.origin, id, run.bearer, 'tools/list')).status).toBe(200);
    const call = agentRpc(ws.origin, id, run.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 1 } });
    const card = await cardFor(phone, 'delete_issue', { id: 1 });
    expect(up.calls.filter((c) => c.tool === 'delete_issue')).toEqual([]); // held until a person answers
    await present(phone, signAnswer(stack, phone.device.secretKey, askOf(card)));
    expect((await call).body?.result).toBeTruthy();
  });

  it('signs in a second time at approval and at connect, and the Mac’s own sign-in still works', async () => {
    const h = await oauthServer('docs');
    const mac = await approved();
    expect(opened).toHaveLength(1);
    expect(hostGrants()).toEqual([server('docs').id]);
    expect(row(mac, 'docs')).toEqual({ state: 'shared' });
    expect(await mcpServerAccessToken(server('docs'), { force: true })).toBeTruthy();
    expect(server('docs').oauth?.state).toBe('connected');

    // Connected after the approval: the desktop calls this when the Mac's own Connect succeeds.
    saveMcpServer({ name: 'wiki', scope: { kind: 'all' }, transport: 'http', url: `${h.mcpUrl}?w=1` });
    await connectMcpServer(server('wiki').id, { clientMetadataUrl: null, callbackPort: 0, openUrl: (url) => browserApproves(h, url) });
    expect(onHost('wiki')).toBeUndefined(); // never pushed without its own sign-in
    await mac.mcp.connected(server('wiki').id);
    expect(opened).toHaveLength(2);
    expect(onHost('wiki')).toBeTruthy();
    expect(hostGrants().sort()).toEqual([server('docs').id, server('wiki').id].sort());
    expect(server('wiki').oauth?.state).toBe('connected');

    const ws = await workspace();
    const run = await ws.launch();
    expect((await agentRpc(ws.origin, server('wiki').id, run.bearer, 'initialize', initialize)).status).toBe(200);
  });

  it('keeps a server marked This Mac only out of the host and the outbox', async () => {
    await oauthServer('docs');
    const { up, key } = await upstream();
    add('issues', up.url, key);
    for (const s of listMcpServers()) setMcpServerMacOnly(s.id, true);
    const mac = await approved();
    await mac.syncSecrets();
    expect(stack.host.store.vault().items).toEqual([]);
    expect([inOutbox(mac, 'docs'), inOutbox(mac, 'issues')]).toEqual([false, false]);
    expect(opened).toEqual([]);
    expect(row(mac, 'docs')).toEqual({ state: 'mac-only' });
    // An edit, or a Connect on the Mac, changes nothing about that.
    edit('issues', up.url, canary());
    await mac.mcp.connected(server('docs').id);
    await mac.syncSecrets();
    expect([stack.host.store.vault().items, opened, server('issues').macOnly]).toEqual([[], [], true]);
  });

  it('switching to This Mac only removes it from the host and ends the host’s sign-in; switching back shares it again', async () => {
    await oauthServer('docs');
    const mac = await approved();
    const id = server('docs').id;
    expect(hostGrants()).toEqual([id]);

    await mac.mcp.setMacOnly(id, true);
    await until(() => !onHost('docs'), 10_000, 'removed');
    expect(hostGrants()).toEqual([]);
    expect(inOutbox(mac, 'docs')).toBe(false);
    expect(stack.host.store.audit().some((a) => a.event === 'mcp-grants-revoked-upstream')).toBe(true);
    await mac.syncSecrets();
    expect(onHost('docs')).toBeUndefined();
    expect(server('docs').oauth?.state).toBe('connected');

    await mac.mcp.setMacOnly(id, false);
    expect(opened).toHaveLength(2);
    expect(onHost('docs')?.version).toBeGreaterThan(1);
    expect(hostGrants()).toEqual([id]);
    expect(row(mac, 'docs')).toEqual({ state: 'shared' });
  });

  it('opting out with the host off drops the queued push, and the host applies the removal when it is back', async () => {
    const { up, key } = await upstream();
    add('issues', up.url, key);
    const mac = await approved();
    expect(onHost('issues')).toBeTruthy();
    stack.stopHost();
    await until(() => !mac.status().online, 10_000, 'offline');
    edit('issues', up.url, canary()); // an edit that cannot be sent yet
    await new Promise((r) => setTimeout(r, 600));
    setMcpServerMacOnly(server('issues').id, true);
    await mac.syncSecrets();
    await until(() => !inOutbox(mac, 'issues'), 20_000, 'out of the outbox');
    await stack.startHost();
    await until(() => !onHost('issues'), 20_000, 'removed');
  });

  it('removes a server that is turned off, removed or disconnected on the Mac', async () => {
    await oauthServer('docs');
    const a = await upstream('a');
    const b = await upstream('b');
    add('off', a.up.url, a.key);
    add('gone', b.up.url, b.key);
    const mac = await approved();
    const names = () => stack.host.store.vault().items.map((i) => i.name).sort();
    expect(names()).toEqual(['docs', 'gone', 'off']);

    setMcpServerEnabled(server('off').id, false);
    removeMcpServer(server('gone').id);
    await disconnectMcpServer(server('docs').id);
    await until(() => names().length === 0, 15_000, 'removed');
    expect(hostGrants()).toEqual([]);
    // A disconnected server is not sent back without a sign-in of either kind.
    await mac.syncSecrets();
    expect(names()).toEqual([]);

    setMcpServerEnabled(server('off').id, true);
    await until(() => names().includes('off'), 10_000, 'back');
  });

  it('keeps what an unreadable server list cannot vouch for', async () => {
    const { up, key } = await upstream();
    add('issues', up.url, key);
    const mac = await approved();
    const list = readFileSync(mcpServersPath(), 'utf8');
    writeFileSync(mcpServersPath(), '{ half');
    await mac.syncSecrets();
    expect(onHost('issues')).toBeTruthy();
    writeFileSync(mcpServersPath(), list);
  });

  it('leaves a server removed from the cloud off until Share', async () => {
    const { up, key } = await upstream();
    add('issues', up.url, key);
    const mac = await approved();
    const phone = await addPhone(stack, clientOf(mac));
    await revokeSecret(phone, mcpItemId(server('issues').id), 1);
    await until(() => !onHost('issues'), 5000, 'revoked');
    await clientOf(mac).sync();
    edit('issues', up.url, canary()); // even with a changed value
    await mac.syncSecrets();
    expect(onHost('issues')).toBeUndefined();
    expect(row(mac, 'issues')).toMatchObject({ state: 'not-shared', reason: 'You removed it from your cloud.' });

    await mac.mcp.share(server('issues').id);
    expect(onHost('issues')?.version).toBe(2);
    expect(row(mac, 'issues')).toEqual({ state: 'shared' });
  });

  it('approves even when a sign-in is skipped, and Share signs in later', async () => {
    await oauthServer('docs');
    const person = browser;
    browser = async () => void setTimeout(() => agent!.mcp.skip(server('docs').id), 20); // closed, then Skip
    const mac = await approved();
    expect(onHost('docs')).toBeUndefined();
    expect(row(mac, 'docs')).toEqual({ state: 'not-shared', reason: 'Your cloud needs its own sign-in.' });
    browser = person;
    await mac.mcp.share(server('docs').id);
    expect(onHost('docs')).toBeTruthy();
  });

  it('says when a server ended the Mac’s sign-in, and Connect on the Mac then takes it out of the cloud', async () => {
    const h = await oauthServer('docs');
    // Stands for a server that ends the first grant when the second is made: the Mac's refresh token stops working.
    browser = async (url) => {
      patchSignIn(server('docs').id, (s) => ({ ...s, refreshToken: 'ended-by-the-server' }));
      await browserApproves(h, url);
    };
    const mac = await approved();
    expect(server('docs').oauth?.state).toBe('needs-auth');
    expect(row(mac, 'docs')).toEqual({ state: 'shared', oneSignIn: true });

    await connectMcpServer(server('docs').id, { clientMetadataUrl: null, callbackPort: 0, openUrl: (url) => browserApproves(h, url) });
    await mac.mcp.connected(server('docs').id);
    expect(onHost('docs')).toBeUndefined();
    expect(opened).toHaveLength(1); // no second sign-in to end the Mac's again
    expect(server('docs').oauth?.state).toBe('connected');
    expect(row(mac, 'docs')).toMatchObject({ state: 'not-shared', oneSignIn: true });
  });

  it('never sends a server at a local address, and takes back one edited to be local', async () => {
    const { up, key } = await upstream();
    add('issues', up.url, key);
    add('local', 'http://localhost:9/mcp', canary());
    const mac = await approved();
    expect(stack.host.store.vault().items.map((i) => i.name)).toEqual(['issues']);
    expect(row(mac, 'local')).toMatchObject({ state: 'mac-only', fixed: true });
    edit('issues', 'http://localhost:9/mcp');
    await until(() => !onHost('issues'), 10_000, 'taken back');
  });

  it('shares with a host approved before this, and says so once', async () => {
    const mac = await approved();
    expect(mac.status().mcpShare.notice).toBe(false); // the approval sheet said it
    updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), mcpNoticeAt: undefined } }), macDir);
    mac.stop();
    const { up, key } = await upstream();
    add('issues', up.url, key);
    const next = await startAgent();
    await until(() => Boolean(onHost('issues')), 10_000, 'shared after the update');
    expect(next.status().mcpShare.notice).toBe(true);
    next.mcp.ackNotice();
    expect(next.status().mcpShare.notice).toBe(false);
    expect(readMacCloudState(macDir).stack?.mcpNoticeAt).toBeTruthy();
  });

  it('leaves no unsent sign-in behind for a server then marked This Mac only', async () => {
    await oauthServer('docs');
    const mac = await approved();
    const id = server('docs').id;
    await mac.mcp.setMacOnly(id, true);
    await until(() => !onHost('docs'), 10_000, 'removed');
    stack.stopHost();
    await until(() => !mac.status().online, 10_000, 'offline');
    await mac.mcp.setMacOnly(id, false); // signs in; the host cannot take it yet
    const grants = () => readFileSync(join(macDir, 'mcp-cloud-grants.json'), 'utf8');
    expect(opened).toHaveLength(2);
    expect(inOutbox(mac, 'docs')).toBe(true);
    await mac.mcp.setMacOnly(id, true);
    await mac.syncSecrets();
    await until(() => !inOutbox(mac, 'docs'), 30_000, 'out of the outbox');
    expect(grants()).not.toContain(id);
    await stack.startHost();
    await new Promise((r) => setTimeout(r, 1000));
    expect(onHost('docs')).toBeUndefined();
  });

  it('reads Off in your cloud for a server switched off in Settings → Cloud, from this Mac or the phone', async () => {
    const { up, key } = await upstream();
    add('issues', up.url, key);
    const mac = await approved();
    const phone = await addPhone(stack, clientOf(mac));
    const id = server('issues').id;
    expect(row(mac, 'issues')).toEqual({ state: 'shared' });

    const view = (await mac.mcpPolicy())!;
    expect((await mac.setMcpPolicy({ serverId: id, enabled: false }, { base: view.version, widens: [] })).ok).toBe(true);
    await mac.mcpPolicy(); // what Settings → Cloud does after a change
    expect(row(mac, 'issues')).toEqual({ state: 'off-in-cloud' });
    // The host keeps the switch across This Mac only and back, so the row never reads Shared in between.
    await mac.mcp.setMacOnly(id, true);
    await until(() => !onHost('issues'), 10_000, 'removed');
    await mac.mcp.setMacOnly(id, false);
    await until(() => row(mac, 'issues')!.state !== 'pending', 10_000, 'shared again');
    expect(row(mac, 'issues')).toEqual({ state: 'off-in-cloud' });

    await setMcpPolicy(phone, { serverId: id, enabled: true });
    await mac.mcp.checkHost(0);
    expect(row(mac, 'issues')).toEqual({ state: 'shared' });
  });

  it('says Needs sign-in when the host’s sign-in stops working, and Sign in puts it right', async () => {
    await oauthServer('docs');
    const mac = await approved();
    const id = server('docs').id;
    const ws = await workspace();
    const run = await ws.launch();
    expect((await agentRpc(ws.origin, id, run.bearer, 'initialize', initialize)).status).toBe(200);

    // The server ends the host's grant: neither of its tokens works any more.
    const vault = stack.host.store.vault();
    const grant = vault.mcp!.grants![id]!;
    stack.host.store.saveVault({ ...vault, mcp: { ...vault.mcp, grants: { [id]: { ...grant, version: 'ended', secrets: { ...grant.secrets, accessToken: canary(), refreshToken: canary() } } } } });
    const next = await ws.launch();
    expect((await agentRpc(ws.origin, id, next.bearer, 'initialize', initialize)).status).not.toBe(200);
    await mac.mcp.checkHost(0);
    expect(row(mac, 'docs')).toEqual({ state: 'needs-sign-in', reason: 'Your cloud’s sign-in stopped working.' });
    expect(server('docs').oauth?.state).toBe('connected'); // the Mac's own sign-in is another one

    await mac.mcp.share(id);
    expect(opened).toHaveLength(2);
    expect(row(mac, 'docs')).toEqual({ state: 'shared' });
    await mac.mcp.checkHost(0);
    expect(row(mac, 'docs')).toEqual({ state: 'shared' });
    const after = await ws.launch();
    expect((await agentRpc(ws.origin, id, after.bearer, 'initialize', initialize)).status).toBe(200);
  });

  it('never reads this Mac’s own removal as the person’s, and signs it again if the app stopped part-way', async () => {
    const { up, key } = await upstream();
    add('issues', up.url, key);
    const mac = await approved();
    const id = server('issues').id;

    const reasons = new Set<string | undefined>();
    await mac.mcp.setMacOnly(id, true);
    await until(() => !onHost('issues'), 10_000, 'removed');
    await mac.mcp.setMacOnly(id, false); // back at once, while the removal may still be on its way
    await until(() => (reasons.add(row(mac, 'issues')!.reason), (onHost('issues')?.version ?? 0) === 2), 10_000, 'shared again');
    await until(() => (reasons.add(row(mac, 'issues')!.reason), row(mac, 'issues')!.state === 'shared'), 10_000, 'row');
    expect([...reasons]).toEqual([undefined]);

    // As a stop between marking it and signing the removal leaves this Mac.
    updateMacCloudState((s) => ({ ...s, stack: { ...s.stack, pushed: { ...(s.stack?.pushed as object), [mcpItemId(id)]: { version: 2, revision: '', signedIn: '', unshared: 'mac-only', revoking: 2 } } } }), macDir);
    await mac.syncSecrets();
    await until(() => (onHost('issues')?.version ?? 0) === 3, 10_000, 'removed, then sent again');
    await until(() => row(mac, 'issues')!.state === 'shared', 10_000, 'row');
    expect(mac.cloudSecrets().find((r) => r.id === mcpItemId(id))).toMatchObject({ version: 3 });
  });

  it('never takes a sign-in that is a GitHub, Fly or Sprites token', () => {
    const grant = (accessToken: string) => ({ url: 'https://mcp.example.com/mcp', grant: { accessToken } });
    expect(withheldMcpReason(grant(`ghp_${'a'.repeat(36)}`))).toMatch(/GitHub/);
    expect(withheldMcpReason(grant(`fo1_${'a'.repeat(40)}`))).toMatch(/Fly or Sprites/);
    expect(withheldMcpReason(grant('opaque-access-token'))).toBeNull();
  });
});
