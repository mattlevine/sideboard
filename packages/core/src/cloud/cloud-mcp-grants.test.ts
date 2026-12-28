import { mkdirSync, readdirSync, readFileSync, statSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { McpHttpHandle } from '../mcp/http/http-server.js';
import { browserApproves, isolatedStore, startOAuthUpstream } from '../agents/registered-mcp-fixtures.js';
import { beginRegisteredMcpLaunch, closeRegisteredMcpProxy, ensureRegisteredMcpProxy } from '../agents/registered-mcp-proxy.js';
import { connectMcpServer, mcpServerAccessToken } from '../integrations/mcp-server-oauth.js';
import { listMcpServers, saveMcpServer, type McpServerRecord } from '../store/mcp-servers.js';
import { readMcpServerOAuth } from '../store/mcp-servers-oauth.js';
import { pushSecrets, workspaceOp, type PushItem } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { cloudMcpRef, forgetCloudMcpGrant, POLICY_CHANGED, prepareCloudMcpGrant, resolveCloudMcpRef, steadyMcpRevision } from './mac-mcp.js';
import { deployedHost } from './testing/host-state.js';
import { cloudMcpPolicyWidens } from './mcp-policy-widen.js';
import { MacCloudAgent } from './mac-agent.js';
import { updateMacCloudState } from './mac-state.js';
import { saveEnvironmentPatch } from '../store/env-vars.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { audits, launchOn, wireWorkspaces, type EnvLaunch, type EnvMachine } from './testing/mcp-env.js';
import { harnessMcp } from './workspace/harness-mcp.js';
import { approveAsOwner } from './testing/flows.js';
import { MitmRelay } from './testing/mitm-relay.js';
import { agentRpc, startMcpUpstream, type McpUpstream } from './testing/mcp-upstream.js';

/**
 * S3 checks 5 and 6 (docs/system/self-hosted-cloud.md §16 S3): the Mac and
 * the cloud host each hold their own OAuth grant for one server, and an agent
 * launched on a workspace gets the per-launch bearer and nothing else.
 */

let store: ReturnType<typeof isolatedStore>;
let macDir: string;
let stack: CloudStack | null = null;
let oauthUp: McpHttpHandle | null = null;
const uppers: McpUpstream[] = [];
const closers: (() => Promise<void>)[] = [];
const prevEnv = { ...process.env };

beforeEach(() => {
  store = isolatedStore();
  macDir = join(store.dataDir, 'cloud');
  mkdirSync(macDir, { recursive: true });
  process.env.SIDEBOARD_APP_DATA = store.dataDir;
  process.env.SIDEBOARD_SECRET_VAULT = 'plain';
  process.env.CODEX_HOME = store.dataDir;
  deployedHost(macDir);
});

afterEach(async () => {
  await closeRegisteredMcpProxy();
  for (const close of closers.splice(0)) await close();
  for (const u of uppers.splice(0)) await u.close();
  await oauthUp?.close();
  oauthUp = null;
  await stack?.close();
  stack = null;
  for (const key of ['SIDEBOARD_APP_DATA', 'SIDEBOARD_SECRET_VAULT', 'CODEX_HOME']) {
    if (prevEnv[key] === undefined) delete process.env[key];
    else process.env[key] = prevEnv[key];
  }
  store.cleanup();
});

const server = (name: string): McpServerRecord => listMcpServers().find((s) => s.name === name)!;

/** A cloud host approved by its owner Mac, on S2's router with S3's broker, and machines `ws_alpha001` (repo A) and `ws_beta00001` (repo B). */
async function cloud(): Promise<{ mac: CloudClient; origin: string; a: EnvMachine; b: EnvMachine; launch: (m?: EnvMachine) => Promise<EnvLaunch> }> {
  stack = await startCloudStack();
  const { mac, result } = await approveAsOwner(stack);
  expect(result.ok).toBe(true);
  await until(() => !stack!.host.hold, 5000, 'attested');
  const wired = await wireWorkspaces(stack);
  closers.push(wired.close);
  const a = await wired.add({ workspaceId: 'ws_alpha001', project: store.repoA });
  const b = await wired.add({ workspaceId: 'ws_beta00001', project: store.repoB });
  const e = { workspaces: wired.workspaces, stack };
  return { mac, origin: a.origin, a, b, launch: (m = a) => launchOn(e, m) };
}

/** "Also in my cloud" for one server, the way the owner Mac does it (mac-mcp.ts). */
async function alsoInMyCloud(mac: CloudClient, record: McpServerRecord, h?: McpHttpHandle): Promise<void> {
  if (h) await prepareCloudMcpGrant(record.id, { clientMetadataUrl: null, openUrl: (url) => browserApproves(h, url) }, macDir);
  const ref = cloudMcpRef(record, macDir, undefined)!;
  expect(ref).toBeTruthy();
  const item = resolveCloudMcpRef(ref, 1, macDir) as PushItem;
  expect((await pushSecrets(mac, [item])).stored).toEqual([item.id]);
  forgetCloudMcpGrant(ref, macDir);
}

const initialize = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agent', version: '0' } };

describe('S3: one grant per host, and nothing but the bearer on the machine', { timeout: 60_000 }, () => {
  it('keeps the Mac’s and the cloud host’s grants separate: both work after 3 rotating refreshes each (s3 check 5)', async () => {
    const h = (oauthUp = await startOAuthUpstream());
    saveMcpServer({ name: 'docs', scope: { kind: 'project', repo: store.repoA }, transport: 'http', url: h.mcpUrl });
    await connectMcpServer(server('docs').id, { clientMetadataUrl: null, openUrl: (url) => browserApproves(h, url) });
    const { mac, origin, launch } = await cloud();
    await alsoInMyCloud(mac, server('docs'), h);

    const backend = stack!.host.mcpBroker.backend;
    const macGrant = () => readMcpServerOAuth(server('docs'))!;
    const cloudRecord = () => backend.list().find((s) => s.id === server('docs').id)!;
    const cloudGrant = () => backend.readOAuth(cloudRecord())!;
    expect(cloudGrant().refreshToken).toBeTruthy();
    expect(cloudGrant().refreshToken).not.toBe(macGrant().refreshToken);
    // The Mac forgot the cloud's grant once the host stored it.
    expect(readFileSync(join(macDir, 'mcp-cloud-grants.json'), 'utf8')).not.toContain(cloudGrant().refreshToken!);

    const macOrigin = await ensureRegisteredMcpProxy();
    const macLaunch = beginRegisteredMcpLaunch(store.repoA, [server('docs').id]);
    const cloudLaunch = await launch();
    const works = async () => {
      const viaMac = await agentRpc(macOrigin, server('docs').id, macLaunch.bearer, 'initialize', initialize);
      const viaCloud = await agentRpc(origin, server('docs').id, cloudLaunch.bearer, 'initialize', initialize);
      return [viaMac.status, viaCloud.status];
    };
    expect(await works()).toEqual([200, 200]);
    for (let cycle = 1; cycle <= 3; cycle++) {
      const before = [macGrant().refreshToken, cloudGrant().refreshToken];
      expect(await mcpServerAccessToken(server('docs'), { force: true })).toBeTruthy();
      expect(await mcpServerAccessToken(cloudRecord(), { force: true }, backend)).toBeTruthy();
      expect(macGrant().refreshToken).not.toBe(before[0]);
      expect(cloudGrant().refreshToken).not.toBe(before[1]);
      expect(await works()).toEqual([200, 200]);
    }
    expect(server('docs').oauth?.state).toBe('connected');
    expect(cloudRecord().oauth?.state).toBe('connected');

    // The control: one grant on both hosts. The cloud's refresh rotates the token, and the Mac is signed out.
    const shared = { ...macGrant() };
    const ref = cloudMcpRef(server('docs'), macDir, undefined);
    expect(ref).toBeNull(); // the Mac never pushes a signed-in server without a cloud sign-in of its own
    const item: PushItem = {
      id: `mcp:${server('docs').id}`,
      project: store.repoA,
      name: 'docs',
      kind: 'mcp',
      version: 2,
      value: JSON.stringify({ v: 1, serverId: server('docs').id, name: 'docs', url: h.mcpUrl, grant: shared }),
      cloudOnly: true,
    };
    await pushSecrets(mac, [item]);
    expect(await mcpServerAccessToken(cloudRecord(), { force: true }, backend)).toBeTruthy();
    expect(await mcpServerAccessToken(server('docs'), { force: true })).toBeNull();
    expect(server('docs').oauth?.state).toBe('needs-auth');
  });

  it('puts no OAuth token or header value on the machine: the spawned harness sees only the per-launch bearer (s3 check 6)', async () => {
    const h = (oauthUp = await startOAuthUpstream());
    const keyA = canary();
    const keyB = canary();
    const upA = await startMcpUpstream({ key: keyA });
    const upB = await startMcpUpstream({ key: keyB });
    uppers.push(upA, upB);
    saveMcpServer({ name: 'docs', scope: { kind: 'all' }, transport: 'http', url: h.mcpUrl });
    saveMcpServer({ name: 'keyed', scope: { kind: 'project', repo: store.repoA }, transport: 'http', url: upA.url, headers: [{ key: 'x-api-key', value: keyA }] });
    saveMcpServer({ name: 'other', scope: { kind: 'project', repo: store.repoB }, transport: 'http', url: upB.url, headers: [{ key: 'x-api-key', value: keyB }] });
    await connectMcpServer(server('docs').id, { clientMetadataUrl: null, openUrl: (url) => browserApproves(h, url) });
    const { mac, origin, a, launch } = await cloud();
    await alsoInMyCloud(mac, server('docs'), h);
    await alsoInMyCloud(mac, server('keyed'));
    await alsoInMyCloud(mac, server('other'));

    const backend = stack!.host.mcpBroker.backend;
    const cloudDocs = backend.list().find((s) => s.name === 'docs')!;
    const cloudSecrets = backend.readOAuth(cloudDocs)!;
    const macSecrets = readMcpServerOAuth(server('docs'))!;
    const forbidden = [
      cloudSecrets.accessToken,
      cloudSecrets.refreshToken!,
      macSecrets.accessToken,
      macSecrets.refreshToken!,
      keyA,
      keyB,
      ...(typeof cloudSecrets.client.client_secret === 'string' ? [cloudSecrets.client.client_secret] : []),
    ];

    // S2's real spawn: the Lead's device sends to the cloud workspace; its host fetches the launch env over 8791
    // (where S3's broker mints the launch's MCP servers) and spawns S2's recorder in place of the harness.
    a.machine.start();
    await until(() => a.machine.host.connected, 5000, 'workspace A connected');
    expect((await workspaceOp(mac, 'ws_alpha001', 'send', { chatId: 'c6', text: 'dump env' })).view).toBe('applied');
    const dumps = () =>
      a.machine.host.store
        .transcript('c6')
        .filter((l) => l.role === 'agent' && l.text.startsWith('{'))
        .map((l) => JSON.parse(l.text) as { env: Record<string, string>; argv: string[] });
    await until(() => dumps().length > 0, 10_000, 'the recorder ran');
    const mcp = JSON.parse(dumps()[0]!.env.SIDEBOARD_MCP_JSON!) as { mcpServers: Record<string, { url: string; headers: { Authorization: string } }> };
    expect(Object.keys(mcp.mcpServers).sort()).toEqual(['docs', 'keyed']);
    const bearer = mcp.mcpServers.keyed!.headers.Authorization.replace('Bearer ', '');
    const servers = Object.entries(mcp.mcpServers).map(([name, s]) => ({ id: s.url.split('/').pop()!, name, transport: 'http' as const, url: s.url, headers: s.headers }));
    // What S2's Claude and Codex launches would carry, built by S2's own helper from the same servers.
    const configs = (['claude', 'codex'] as const).map((h) => JSON.stringify(harnessMcp(h, servers)));

    const everything: string[] = [JSON.stringify(dumps()), ...configs];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else everything.push(readFileSync(p, 'utf8'));
      }
    };
    walk(a.machine.dir);
    const text = everything.join('\n');
    for (const secret of forbidden) expect(text.includes(secret), 'a credential reached the machine').toBe(false);
    // Only the per-launch bearer, and only this project's servers.
    expect(text).toContain(bearer);
    expect(text).toContain('http://mcp.sideboard.internal/mcp/');
    expect(text).not.toContain(upB.url);
    expect(text).not.toContain(server('other').id);

    // The recorder exited, so its launch ended: the bearer is dead. A live launch works, the broker adding the credentials itself.
    await until(() => stack!.host.store.audit().some((x) => x.event === 'mcp-launch-ended' && x.data.workspace === 'ws_alpha001'), 5000, 'launch ended with the agent');
    expect((await agentRpc(origin, server('keyed').id, bearer, 'tools/list')).status).toBe(401);
    const live = await launch();
    expect((await agentRpc(origin, server('keyed').id, live.bearer, 'tools/list')).status).toBe(200);
    expect(upA.keys).toContain(keyA);
  });

  it('makes a project change a new revision to sync, and refuses a queued reference to the old scope (#4)', async () => {
    const key = canary();
    const up = await startMcpUpstream({ key });
    uppers.push(up);
    saveMcpServer({ name: 'keyed', scope: { kind: 'project', repo: store.repoA }, transport: 'http', url: up.url, headers: [{ key: 'x-api-key', value: key }] });
    const { mac, a, b, launch } = await cloud();
    const first = cloudMcpRef(server('keyed'), macDir, undefined)!;
    expect(first.scope).toBe(store.repoA);
    expect((await pushSecrets(mac, [resolveCloudMcpRef(first, 1, macDir)!])).stored).toEqual([first.itemId]);
    const pushed = steadyMcpRevision(first.localRevision);
    expect(cloudMcpRef(server('keyed'), macDir, pushed)).toBeNull();

    // Moved to project B, header values kept.
    saveMcpServer({ id: server('keyed').id, name: 'keyed', scope: { kind: 'project', repo: store.repoB }, transport: 'http', url: up.url, headers: [{ key: 'x-api-key' }] });
    expect(resolveCloudMcpRef(first, 2, macDir)).toBeNull();
    const moved = cloudMcpRef(server('keyed'), macDir, pushed)!;
    expect(moved.scope).toBe(store.repoB);
    expect((await pushSecrets(mac, [resolveCloudMcpRef(moved, 2, macDir)!])).stored).toEqual([moved.itemId]);
    // On the cloud host the old project lost it, at once.
    expect((await launch(a)).servers).toEqual([]);
    expect((await launch(b)).servers.map((s) => s.name)).toEqual(['keyed']);
  });

  it('offers, signs in for and resolves no MCP server on a Mac with no cloud host (#7)', async () => {
    const h = (oauthUp = await startOAuthUpstream());
    saveMcpServer({ name: 'docs', scope: { kind: 'all' }, transport: 'http', url: h.mcpUrl });
    await connectMcpServer(server('docs').id, { clientMetadataUrl: null, openUrl: (url) => browserApproves(h, url) });
    const ref = cloudMcpRef({ ...server('docs'), oauth: undefined }, macDir, undefined)!;
    const opened: string[] = [];
    const agent = new MacCloudAgent({ relayUrl: 'ws://127.0.0.1:9/remote', accountToken: '', dir: macDir, openUrl: (url) => void opened.push(url) });
    expect(agent.candidates().some((c) => c.kind === 'mcp')).toBe(true);

    rmSync(join(macDir, 'state.json')); // no host: never deployed, or destroyed
    expect(agent.candidates().filter((c) => c.kind === 'mcp')).toEqual([]);
    await expect(prepareCloudMcpGrant(server('docs').id, { openUrl: (url) => void opened.push(url) }, macDir)).rejects.toThrow(/No cloud host/);
    expect(await agent.approve([`mcp:${server('docs').id}`])).toMatchObject({ ok: false });
    expect(opened).toEqual([]);
    // A reference queued while there was a host no longer resolves.
    expect(resolveCloudMcpRef(ref, 1, macDir)).toBeNull();
  });
  it('syncs a re-scoped server while connected, through the Mac’s own sync, with no reconnect (second review, #3)', async () => {
    const key = canary();
    const up = await startMcpUpstream({ key });
    uppers.push(up);
    saveMcpServer({ name: 'keyed', scope: { kind: 'project', repo: store.repoA }, transport: 'http', url: up.url, headers: [{ key: 'x-api-key', value: key }] });
    stack = await startCloudStack();
    const s = stack;
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: s.deviceId, relayUrl: s.relayUrl, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), macDir);
    const agent = new MacCloudAgent({ relayUrl: s.relayUrl, accountToken: s.macToken, dir: macDir });
    closers.push(async () => agent.stop());
    await agent.start();
    expect((await agent.approve([])).ok).toBe(true);
    const id = `mcp:${server('keyed').id}`;
    expect(s.host.store.vault().items.map((i) => i.id)).toContain(id); // §23: shared at approval, with no choice made
    const project = () => s.host.store.vault().items.find((i) => i.id === id)?.project;
    expect(project()).toBe(store.repoA);
    // Moved to project B in Settings; nothing calls sync.
    saveMcpServer({ id: server('keyed').id, name: 'keyed', scope: { kind: 'project', repo: store.repoB }, transport: 'http', url: up.url, headers: [{ key: 'x-api-key' }] });
    await until(() => project() === store.repoB, 8000, 'the re-scope reached the cloud host');
    expect(s.host.store.vault().items.find((i) => i.id === id)?.version).toBe(2);
  });
  it('ends on the latest scope when a sync times out and its reply comes late: the late reply finishes its own push, then B goes as the next version (third review, #1)', async () => {
    const key = canary();
    const up = await startMcpUpstream({ key });
    uppers.push(up);
    saveMcpServer({ name: 'keyed', scope: { kind: 'project', repo: store.repoA }, transport: 'http', url: up.url, headers: [{ key: 'x-api-key', value: key }] });
    stack = await startCloudStack();
    const s = stack;
    // While `slow`, every reply from the host comes 1.5 s late, past the Mac's 1 s operation wait.
    const mitm = new MitmRelay(s.relayUrl);
    await mitm.start();
    closers.push(() => mitm.close());
    let slow = false;
    mitm.rules = [({ dir, msg, conn, text }) => {
      if (slow && dir === 'down' && msg.type === 'cloud_frame') {
        setTimeout(() => conn.send('down', text), 1500);
        return 'drop';
      }
    }];
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: s.deviceId, relayUrl: mitm.url, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), macDir);
    const agent = new MacCloudAgent({ relayUrl: mitm.url, accountToken: s.macToken, dir: macDir, opTimeoutMs: 1000 });
    closers.push(async () => agent.stop());
    await agent.start();
    expect((await agent.approve([])).ok).toBe(true);
    const id = `mcp:${server('keyed').id}`;
    expect(s.host.store.vault().items.map((i) => i.id)).toContain(id); // §23: shared at approval, with no choice made
    const onHost = () => s.host.store.vault().items.find((i) => i.id === id);

    slow = true;
    const edit = (scope: { kind: 'all' } | { kind: 'project'; repo: string }) =>
      saveMcpServer({ id: server('keyed').id, name: 'keyed', scope, transport: 'http', url: up.url, headers: [{ key: 'x-api-key' }] });
    edit({ kind: 'all' });
    await until(() => onHost()?.project === '', 5000, 'the All push reached the host');
    edit({ kind: 'project', repo: store.repoB });
    // The All push times out on the Mac. It is not "done": its receipt is found by opId, and B goes as the next version.
    await until(() => onHost()?.project === store.repoB, 20_000, 'the cloud ends on B');
    expect(onHost()?.version).toBe(3);
    await until(() => agent.pushedState()[id]?.version === 3, 10_000, 'the Mac recorded what the host stored');
    expect(audits(s, 'push-refused')).toEqual([]);
    // Replies on time again: a later sync finds nothing to send, and the host stays on B.
    slow = false;
    expect(await agent.syncSecrets()).toEqual([]);
    expect(onHost()).toMatchObject({ project: store.repoB, version: 3 });
  });
  it('ends on the latest scope when a sync times out and its reply is lost: after a restart, the push is found by opId before the next version (third review, #1)', async () => {
    const key = canary();
    const up = await startMcpUpstream({ key });
    uppers.push(up);
    saveMcpServer({ name: 'keyed', scope: { kind: 'project', repo: store.repoA }, transport: 'http', url: up.url, headers: [{ key: 'x-api-key', value: key }] });
    stack = await startCloudStack();
    const s = stack;
    // The host's reply to the All push never arrives (the session breaks with it).
    const mitm = new MitmRelay(s.relayUrl);
    await mitm.start();
    closers.push(() => mitm.close());
    let lose = 0;
    mitm.rules = [({ dir, msg }) => (lose > 0 && dir === 'down' && msg.type === 'cloud_frame' ? (lose--, 'drop') : undefined)];
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: s.deviceId, relayUrl: mitm.url, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), macDir);
    const opts = { relayUrl: mitm.url, accountToken: s.macToken, dir: macDir, opTimeoutMs: 1000 };
    const first = new MacCloudAgent(opts);
    closers.push(async () => first.stop());
    await first.start();
    expect((await first.approve([])).ok).toBe(true);
    const id = `mcp:${server('keyed').id}`;
    expect(s.host.store.vault().items.map((i) => i.id)).toContain(id); // §23: shared at approval, with no choice made
    const onHost = () => s.host.store.vault().items.find((i) => i.id === id);
    const edit = (scope: { kind: 'all' } | { kind: 'project'; repo: string }) =>
      saveMcpServer({ id: server('keyed').id, name: 'keyed', scope, transport: 'http', url: up.url, headers: [{ key: 'x-api-key' }] });
    lose = 1;
    edit({ kind: 'all' });
    await until(() => onHost()?.project === '', 5000, 'the All push reached the host');
    await new Promise((r) => setTimeout(r, 1500));
    edit({ kind: 'project', repo: store.repoB });
    expect(first.pushedState()[id]?.version).toBe(1);
    // The app restarts. The queued All push is not stale and not done: the host's receipt says it stored v2, so B is v3.
    first.stop();
    const agent = new MacCloudAgent(opts);
    closers.push(async () => agent.stop());
    await agent.start();
    await until(() => onHost()?.project === store.repoB, 15_000, 'the cloud ends on B');
    expect(onHost()?.version).toBe(3);
    await until(() => agent.pushedState()[id]?.version === 3, 10_000, 'the Mac recorded what the host stored');
    expect(audits(s, 'push-refused')).toEqual([]);
    expect(await agent.syncSecrets()).toEqual([]);
  });
  it('reads and changes the cloud MCP policy from the Mac, only while connected to a host (second review, #5)', async () => {
    const key = canary();
    const up = await startMcpUpstream({ key });
    uppers.push(up);
    saveMcpServer({ name: 'keyed', scope: { kind: 'project', repo: store.repoA }, transport: 'http', url: up.url, headers: [{ key: 'x-api-key', value: key }] });
    stack = await startCloudStack();
    const s = stack;
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: s.deviceId, relayUrl: s.relayUrl, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), macDir);
    const agent = new MacCloudAgent({ relayUrl: s.relayUrl, accountToken: s.macToken, dir: macDir });
    closers.push(async () => agent.stop());
    await agent.start();
    expect((await agent.approve([])).ok).toBe(true);
    const serverId = server('keyed').id;
    await agent.addToCloud([`mcp:${serverId}`]);
    // An agent in a cloud workspace lists the tools; the policy view shows them with the server's hints.
    const wired = await wireWorkspaces(s);
    closers.push(wired.close);
    const a = await wired.add({ workspaceId: 'ws_alpha001', project: store.repoA });
    const launch = await launchOn({ workspaces: wired.workspaces, stack: s }, a);
    await agentRpc(a.origin, serverId, launch.bearer, 'tools/list');
    const view = (await agent.mcpPolicy())!;
    expect(view.servers).toMatchObject([{ id: serverId, name: 'keyed', project: store.repoA, enabled: true, tools: { mode: 'all' } }]);
    expect(view.servers[0]!.listed.find((t) => t.name === 'delete_issue')).toEqual({ name: 'delete_issue', destructiveHint: true, readOnlyHint: false });

    const nothingWidens = async () => ({ base: (await agent.mcpPolicy())!.version, widens: [] });
    expect(await agent.setMcpPolicy({ serverId, tools: { mode: 'deny', tools: ['secret_tool'] }, marks: { close_issue: 'destructive' } }, await nothingWidens())).toEqual({ ok: true, message: 'Saved.' });
    expect(await agent.setMcpPolicy({ project: store.repoA, mcpWrite: 'never' }, await nothingWidens())).toEqual({ ok: true, message: 'Saved.' });
    expect(await agent.setMcpPolicy({ serverId, enabled: false }, await nothingWidens())).toEqual({ ok: true, message: 'Saved.' });
    const after = (await agent.mcpPolicy())!;
    expect(after.servers[0]).toMatchObject({ enabled: false, tools: { mode: 'deny', tools: ['secret_tool'] }, marks: { close_issue: 'destructive' } });
    expect(after.projects).toEqual({ [store.repoA]: 'never' });

    // With no connection to the host: nothing to read, nothing changed.
    agent.stop();
    expect(await agent.mcpPolicy()).toBeNull();
    expect(await agent.setMcpPolicy({ serverId, enabled: true }, { base: after.version, widens: [] })).toMatchObject({ ok: false });
    expect(s.host.mcpBroker.policyView().servers[0]!.enabled).toBe(false);
  });
  it('records a cloud-only confirmation whose reply comes late at the version and mark the host stored, after a mixed key and MCP approval (fourth review, #2)', async () => {
    const key = canary();
    const up = await startMcpUpstream({ key });
    uppers.push(up);
    saveMcpServer({ name: 'keyed', scope: { kind: 'project', repo: store.repoA }, transport: 'http', url: up.url, headers: [{ key: 'x-api-key', value: key }] });
    saveEnvironmentPatch({ REVIEW_KEY: canary() });
    stack = await startCloudStack();
    const s = stack;
    // While `slow`, every reply from the host comes 1.5 s late, past the Mac's 1 s operation wait.
    const mitm = new MitmRelay(s.relayUrl);
    await mitm.start();
    closers.push(() => mitm.close());
    let slow = false;
    let held = 0;
    let line = Promise.resolve();
    // And in order, as a relay delivers: nothing passes a reply still held (the Mac polls from approval on).
    mitm.rules = [({ dir, msg, conn, text }) => {
      if (dir !== 'down' || msg.type !== 'cloud_frame' || (!slow && held === 0)) return;
      const late = new Promise((r) => setTimeout(r, slow ? 1500 : 0));
      held += 1;
      line = Promise.all([line, late]).then(() => void ((held -= 1), conn.send('down', text)));
      return 'drop';
    }];
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: s.deviceId, relayUrl: mitm.url, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), macDir);
    const agent = new MacCloudAgent({ relayUrl: mitm.url, accountToken: s.macToken, dir: macDir, opTimeoutMs: 1000 });
    closers.push(async () => agent.stop());
    await agent.start();
    const env = 'env::REVIEW_KEY';
    const mcp = `mcp:${server('keyed').id}`;
    // One approval with a key shared with this Mac and an MCP server.
    expect((await agent.approve([env, mcp])).ok).toBe(true);
    const onHost = () => s.host.store.vault().items.find((i) => i.id === env);
    expect(onHost()).toMatchObject({ version: 1, cloudOnly: false });
    expect(s.host.store.vault().items.some((i) => i.id === mcp)).toBe(true);

    // "Mark cloud-only", with the reply late: the host stores v2, confirmed; the Mac records exactly that.
    slow = true;
    expect(await agent.confirmCloudOnly([env])).toEqual([]);
    await until(() => onHost()?.version === 2 && onHost()?.cloudOnlyConfirmed === true, 5000, 'the host confirmed the key');
    await until(() => agent.pushedState()[env]?.version === 2, 8000, 'the Mac recorded the late reply');
    expect(agent.pushedState()[env]).toMatchObject({ version: 2, cloudOnly: true });
    expect(agent.cloudSecrets().find((c) => c.id === env)).toMatchObject({ version: 2, cloudOnly: true });

    // The next rotation goes as v3, still cloud-only, and nothing is refused.
    slow = false;
    await until(() => held === 0, 8000, 'the late replies delivered');
    saveEnvironmentPatch({ REVIEW_KEY: canary() });
    await agent.syncSecrets();
    expect(onHost()).toMatchObject({ version: 3, cloudOnly: true, cloudOnlyConfirmed: true });
    expect(agent.pushedState()[env]?.version).toBe(3);
    expect(audits(s, 'push-refused')).toEqual([]);
  });
  it('confirms a denied tool as newly allowed after a re-scope cleared the listing, so an unconfirmed All is refused (fourth review, #1)', async () => {
    const key = canary();
    const up = await startMcpUpstream({ key });
    uppers.push(up);
    saveMcpServer({ name: 'keyed', scope: { kind: 'project', repo: store.repoA }, transport: 'http', url: up.url, headers: [{ key: 'x-api-key', value: key }] });
    stack = await startCloudStack();
    const s = stack;
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: s.deviceId, relayUrl: s.relayUrl, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), macDir);
    const agent = new MacCloudAgent({ relayUrl: s.relayUrl, accountToken: s.macToken, dir: macDir });
    closers.push(async () => agent.stop());
    await agent.start();
    expect((await agent.approve([])).ok).toBe(true);
    const serverId = server('keyed').id;
    await agent.addToCloud([`mcp:${serverId}`]);
    const wired = await wireWorkspaces(s);
    closers.push(wired.close);
    const a = await wired.add({ workspaceId: 'ws_alpha001', project: store.repoA });
    await agentRpc(a.origin, serverId, (await launchOn({ workspaces: wired.workspaces, stack: s }, a)).bearer, 'tools/list');
    const v0 = (await agent.mcpPolicy())!;
    expect(await agent.setMcpPolicy({ serverId, tools: { mode: 'deny', tools: ['delete_issue'] } }, { base: v0.version, widens: [] })).toMatchObject({ ok: true });
    // Moved to project B: the host forgets what the server listed.
    saveMcpServer({ id: serverId, name: 'keyed', scope: { kind: 'project', repo: store.repoB }, transport: 'http', url: up.url, headers: [{ key: 'x-api-key' }] });
    await until(() => s.host.mcpBroker.policyView().servers[0]?.project === store.repoB, 8000, 'the re-scope reached the cloud host');
    const v1 = (await agent.mcpPolicy())!;
    expect(v1.servers[0]!.listed).toEqual([]);
    const toAll = { serverId, tools: { mode: 'all' as const } };
    // Through IPC with nothing confirmed: refused, and delete_issue stays denied.
    expect(await agent.setMcpPolicy(toAll, { base: v1.version, widens: [] })).toEqual({ ok: false, message: POLICY_CHANGED, review: true });
    expect(s.host.mcpBroker.policyView().servers[0]!.tools).toEqual({ mode: 'deny', tools: ['delete_issue'] });
    const widens = ['delete_issue on keyed', 'tools keyed has not listed yet'];
    expect(cloudMcpPolicyWidens(v1, toAll)).toEqual(widens);
    expect(await agent.setMcpPolicy(toAll, { base: v1.version, widens: ['delete_issue on keyed'] })).toMatchObject({ ok: false, review: true });
    expect(await agent.setMcpPolicy(toAll, { base: v1.version, widens })).toEqual({ ok: true, message: 'Saved.' });
  });
  it('applies a policy change only with the exact widening confirmed against the host’s current version, checked in main (third review, #2)', async () => {
    const key = canary();
    const up = await startMcpUpstream({ key });
    uppers.push(up);
    saveMcpServer({ name: 'keyed', scope: { kind: 'project', repo: store.repoA }, transport: 'http', url: up.url, headers: [{ key: 'x-api-key', value: key }] });
    stack = await startCloudStack();
    const s = stack;
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: s.deviceId, relayUrl: s.relayUrl, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), macDir);
    const agent = new MacCloudAgent({ relayUrl: s.relayUrl, accountToken: s.macToken, dir: macDir });
    closers.push(async () => agent.stop());
    await agent.start();
    expect((await agent.approve([])).ok).toBe(true);
    const serverId = server('keyed').id;
    await agent.addToCloud([`mcp:${serverId}`]);
    const wired = await wireWorkspaces(s);
    closers.push(wired.close);
    const a = await wired.add({ workspaceId: 'ws_alpha001', project: store.repoA });
    await agentRpc(a.origin, serverId, (await launchOn({ workspaces: wired.workspaces, stack: s }, a)).bearer, 'tools/list');
    const tools = () => s.host.mcpBroker.policyView().servers[0]!.tools;
    const v0 = (await agent.mcpPolicy())!;
    expect(await agent.setMcpPolicy({ serverId, tools: { mode: 'deny', tools: ['delete_issue'] } }, { base: v0.version, widens: [] })).toEqual({ ok: true, message: 'Saved.' });
    const toAll = { serverId, tools: { mode: 'all' as const } };

    // The IPC handler called directly, with no confirmation or a wrong one: refused, nothing applied.
    const v1 = (await agent.mcpPolicy())!;
    expect(await agent.setMcpPolicy(toAll)).toEqual({ ok: false, message: POLICY_CHANGED, review: true });
    expect(await agent.setMcpPolicy(toAll, { base: v1.version, widens: [] })).toMatchObject({ ok: false, review: true });
    expect(await agent.setMcpPolicy(toAll, { base: v0.version, widens: ['delete_issue on keyed'] })).toMatchObject({ ok: false, review: true });
    expect(tools()).toEqual({ mode: 'deny', tools: ['delete_issue'] });

    // A stale prompt: it names delete_issue; close_issue is denied meanwhile; its Allow would restore both.
    const prompt = { base: v1.version, widens: cloudMcpPolicyWidens(v1, toAll) };
    expect(prompt.widens).toEqual(['delete_issue on keyed']);
    expect(await agent.setMcpPolicy({ serverId, tools: { mode: 'deny', tools: ['delete_issue', 'close_issue'] } }, { base: v1.version, widens: [] })).toMatchObject({ ok: true });
    expect(await agent.setMcpPolicy(toAll, prompt)).toEqual({ ok: false, message: POLICY_CHANGED, review: true });
    expect(tools()).toEqual({ mode: 'deny', tools: ['delete_issue', 'close_issue'] });

    // Reviewed again: the exact list against the current version applies.
    const v2 = (await agent.mcpPolicy())!;
    expect(await agent.setMcpPolicy(toAll, { base: v2.version, widens: ['delete_issue on keyed', 'close_issue on keyed'] })).toEqual({ ok: true, message: 'Saved.' });
    expect(tools()).toEqual({ mode: 'all' });
  });
  it('ends on the latest scope when syncs overlap: A, then All with its reply delayed, then B (follow-up review, #3)', async () => {
    const key = canary();
    const up = await startMcpUpstream({ key });
    uppers.push(up);
    saveMcpServer({ name: 'keyed', scope: { kind: 'project', repo: store.repoA }, transport: 'http', url: up.url, headers: [{ key: 'x-api-key', value: key }] });
    stack = await startCloudStack();
    const s = stack;
    // The relay path the Mac uses, with a switch that holds every reply from the host for 1.5 s.
    const mitm = new MitmRelay(s.relayUrl);
    await mitm.start();
    closers.push(() => mitm.close());
    let slow = false;
    mitm.rules = [({ dir, msg, conn, text }) => {
      if (slow && dir === 'down' && msg.type === 'cloud_frame') {
        setTimeout(() => conn.send('down', text), 1500);
        return 'drop';
      }
    }];
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: s.deviceId, relayUrl: mitm.url, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), macDir);
    const agent = new MacCloudAgent({ relayUrl: mitm.url, accountToken: s.macToken, dir: macDir });
    closers.push(async () => agent.stop());
    await agent.start();
    expect((await agent.approve([])).ok).toBe(true);
    const id = `mcp:${server('keyed').id}`;
    expect(s.host.store.vault().items.map((i) => i.id)).toContain(id); // §23: shared at approval, with no choice made
    const onHost = () => s.host.store.vault().items.find((i) => i.id === id);
    expect(onHost()).toMatchObject({ project: store.repoA, version: 1 });

    slow = true;
    const edit = (scope: { kind: 'all' } | { kind: 'project'; repo: string }) =>
      saveMcpServer({ id: server('keyed').id, name: 'keyed', scope, transport: 'http', url: up.url, headers: [{ key: 'x-api-key' }] });
    edit({ kind: 'all' });
    // The All push is on its way and its reply is held when the person picks B.
    await until(() => onHost()?.project === '', 5000, 'the All push reached the host');
    edit({ kind: 'project', repo: store.repoB });
    await until(() => onHost()?.project === store.repoB, 15_000, 'the cloud ends on B');
    slow = false;
    expect(onHost()?.version).toBe(3);
    expect(audits(s, 'push-refused')).toEqual([]);
  });
});
