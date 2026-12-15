import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { answerCard, lockCloud, pushSecrets, revokeSecret, setMcpPolicy, type PushItem } from './client/client-flows.js';
import { MacCloudAgent } from './mac-agent.js';
import { updateMacCloudState } from './mac-state.js';
import { toolDestructive, type CloudMcpServerValue, type McpGrantSecrets } from './mcp-item.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { audits, cardFor, closeEnv, launchIn, launchOn, rpcError, serverItem, setup, wireWorkspaces } from './testing/mcp-env.js';
import { agentHttp, agentRpc, startMcpUpstream, type McpUpstream } from './testing/mcp-upstream.js';

/**
 * Regression tests for the review of #600 (S3, docs/system/self-hosted-cloud.md
 * §2.6, §6.3): each fails without its fix.
 */

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  await closeEnv();
});

/** An RFC 7009 revocation endpoint that records every token it is sent. */
async function revoker(): Promise<{ origin: string; tokens: string[] }> {
  const tokens: string[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const token = new URLSearchParams(Buffer.concat(chunks).toString('utf8')).get('token');
      if (token) tokens.push(token);
      res.writeHead(200).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise<void>((r) => server.close(() => r())));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, tokens };
}

function grant(revokeOrigin: string): McpGrantSecrets {
  return {
    accessToken: canary(),
    refreshToken: canary(),
    client: { client_id: 'sideboard-cloud' },
    authorizationServerUrl: revokeOrigin,
    metadata: { revocation_endpoint: `${revokeOrigin}/revoke` },
  };
}

function signedInItem(serverId: string, url: string, key: string, version: number, g?: McpGrantSecrets): PushItem {
  const value: CloudMcpServerValue = { v: 1, serverId, name: serverId, url, headers: { 'x-api-key': key }, ...(g ? { grant: g } : {}) };
  return { id: `mcp:${serverId}`, project: '/repo/a', name: serverId, kind: 'mcp', version, value: JSON.stringify(value), cloudOnly: true };
}

describe('review of #600: the broker on the cloud host', { timeout: 40_000 }, () => {
  it('rechecks the tool list and the project’s write mode after the wait, before forwarding (#3)', async () => {
    const { stack, origin, phone, upA } = await setup();
    const a = await launchIn('a');
    await agentRpc(origin, 'srv-a', a.bearer, 'tools/list');
    const cases: [number, () => Promise<unknown>, () => Promise<unknown>, RegExp][] = [
      [1, () => setMcpPolicy(phone, { serverId: 'srv-a', tools: { mode: 'deny', tools: ['delete_issue'] } }), () => setMcpPolicy(phone, { serverId: 'srv-a', tools: { mode: 'all' } }), /taken off/],
      [2, () => setMcpPolicy(phone, { project: '/repo/a', mcpWrite: 'never' }), () => setMcpPolicy(phone, { project: '/repo/a', mcpWrite: 'ask' }), /mcp-write: never/],
    ];
    for (const [id, change, undo, why] of cases) {
      const held = agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id } });
      const card = await cardFor(phone, 'delete_issue', { id });
      await change();
      expect((await answerCard(phone, card.askId, 'allow')).view).toBe('applied');
      expect(rpcError((await held).body)?.message).toMatch(why);
      await undo();
    }
    expect(upA.calls.filter((c) => c.tool === 'delete_issue')).toEqual([]);
    expect(audits(stack, 'mcp-call').filter((c) => c.data.tool === 'delete_issue').map((c) => c.data.outcome)).toEqual(['refused-after-approval', 'refused-after-approval']);
  });

  it('keeps the cloud grant when a header-only push comes before its first refresh, and stores one copy (#5)', async () => {
    const { stack, mac, upA, keyA } = await setup();
    const r = await revoker();
    const g = grant(r.origin);
    expect((await pushSecrets(mac, [signedInItem('srv-g', upA.url, keyA, 1, g)])).stored).toEqual(['mcp:srv-g']);
    // A changed header value: no new sign-in, so no grant in the push.
    expect((await pushSecrets(mac, [signedInItem('srv-g', upA.url, keyA, 2)])).stored).toEqual(['mcp:srv-g']);
    const backend = stack.host.mcpBroker.backend;
    const record = backend.list().find((s) => s.id === 'srv-g')!;
    expect(record.oauth?.state).toBe('connected');
    expect(backend.readOAuth(record)?.refreshToken).toBe(g.refreshToken);
    // The item no longer carries the grant: the host's copy is the only one.
    expect(stack.host.store.vault().items.find((i) => i.id === 'mcp:srv-g')!.value).not.toContain(g.accessToken);
    expect(r.tokens).toEqual([]);
  });

  it('revokes a pushed, never-refreshed grant upstream on revoke, and every grant on Lock (#6)', async () => {
    const { stack, mac, phone, upA, keyA } = await setup();
    const r = await revoker();
    const revoked = grant(r.origin);
    const kept = grant(r.origin);
    await pushSecrets(mac, [signedInItem('srv-g', upA.url, keyA, 1, revoked), signedInItem('srv-h', upA.url, keyA, 1, kept)]);
    await revokeSecret(phone, 'mcp:srv-g', 1);
    await until(() => r.tokens.includes(revoked.refreshToken!) && r.tokens.includes(revoked.accessToken), 5000, 'revoked upstream');
    expect(r.tokens).not.toContain(kept.refreshToken);
    const lock = await lockCloud(phone);
    expect(lock.hostConfirmed).toBe(true);
    await until(() => r.tokens.includes(kept.refreshToken!) && r.tokens.includes(kept.accessToken), 5000, 'revoked upstream on Lock');
    expect(stack.host.lockStatement?.upstreamRevocations).toBe(1);
    expect(audits(stack, 'mcp-grants-revoked-upstream').map((e) => e.data.count)).toEqual([1, 1]);
  });

  it('audits every MCP request, and every invalid tools/call, with metadata only (#8)', async () => {
    const { stack, origin } = await setup();
    const a = await launchIn('a');
    await agentRpc(origin, 'srv-a', a.bearer, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'a', version: '0' } });
    await agentRpc(origin, 'srv-a', a.bearer, 'tools/list');
    await agentHttp(origin, '/mcp/srv-a', {
      method: 'POST',
      headers: { authorization: `Bearer ${a.bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    await agentHttp(origin, '/mcp/srv-a', { headers: { authorization: `Bearer ${a.bearer}` } });
    const invalid = await agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: [1] });
    expect(rpcError(invalid.body)?.code).toBe(-32602);
    const seen = audits(stack, 'mcp-request').map((e) => [e.data.http, e.data.methods, e.data.outcome]);
    expect(seen).toEqual([
      ['POST', ['initialize'], 'forwarded'],
      ['POST', ['tools/list'], 'forwarded'],
      ['POST', ['notifications/initialized'], 'forwarded'],
      ['GET', [], 'forwarded'],
      ['POST', ['tools/call'], 'refused-invalid'],
    ]);
    expect(audits(stack, 'mcp-request').every((e) => e.data.workspace === 'ws_alpha001' && e.data.launch === a.launch)).toBe(true);
  });

  it('counts conflicting hints (destructive and read-only) as destructive unless the person marked the tool (#9)', () => {
    expect(toolDestructive(undefined, { destructiveHint: true, readOnlyHint: true })).toBe(true);
    expect(toolDestructive('safe', { destructiveHint: true, readOnlyHint: true })).toBe(false);
    expect(toolDestructive(undefined, { readOnlyHint: true })).toBe(false);
  });
});

describe('review of #600: the Mac answers an mcp-write ask (#2)', { timeout: 40_000 }, () => {
  let stack: CloudStack;
  let up: McpUpstream;

  it('shows the held call in the Mac’s asks and releases it with Allow, refuses it with Deny, both signed by this Mac', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mac-asks-'));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    stack = await startCloudStack();
    closers.push(() => stack.close());
    const s = stack;
    updateMacCloudState((state) => ({ ...state, relay: { deviceId: s.deviceId, relayUrl: s.relayUrl, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), dir);
    const agent = new MacCloudAgent({ relayUrl: s.relayUrl, accountToken: s.macToken, dir });
    closers.push(() => agent.stop());
    await agent.start();
    expect((await agent.approve([])).ok).toBe(true);
    const key = canary();
    up = await startMcpUpstream({ key });
    closers.push(() => up.close());
    // The server as an owner push leaves it (the Mac's push path is covered in cloud-mcp-grants.test.ts).
    const vault = s.host.store.vault();
    s.host.store.saveVault({ ...vault, items: [...vault.items, { ...serverItem('srv-a', '/repo/a', up.url, key), cloudOnly: true }] });
    const wired = await wireWorkspaces(s);
    closers.push(wired.close);
    const machine = await wired.add({ workspaceId: 'ws_alpha001', project: '/repo/a' });
    const listener = { origin: machine.origin };
    const a = await launchOn({ workspaces: wired.workspaces, stack: s }, machine);
    await agentRpc(listener.origin, 'srv-a', a.bearer, 'tools/list');

    const held = agentRpc(listener.origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 1 } });
    await until(() => agent.status().asks.length === 1, 10_000, 'the ask reached the Mac');
    const ask = agent.status().asks[0]!;
    expect(ask).toMatchObject({ title: 'Allow delete_issue on issues-srv-a?', detail: '{"id":1}', server: 'srv-a', tool: 'delete_issue', workspace: 'ws_alpha001', launch: a.launch });
    expect(await agent.answerAsk(ask.askId, 'allow')).toEqual({ ok: true, message: 'Allowed.' });
    expect((await held).body?.result).toBeTruthy();
    expect(up.calls.filter((c) => c.tool === 'delete_issue')).toHaveLength(1);

    const denied = agentRpc(listener.origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 2 } });
    await until(() => agent.status().asks.some((x) => x.detail === '{"id":2}'), 10_000, 'the second ask');
    expect(await agent.answerAsk(agent.status().asks.find((x) => x.detail === '{"id":2}')!.askId, 'deny')).toEqual({ ok: true, message: 'Denied.' });
    expect(rpcError((await denied).body)?.message).toMatch(/did not allow/);
    expect(up.calls.filter((c) => c.tool === 'delete_issue')).toHaveLength(1);
    const answers = audits(stack, 'card-answered').filter((e) => e.data.kind === 'mcp-write');
    expect(answers.map((e) => e.data.decision)).toEqual(['allow', 'deny']);
    expect(answers.every((e) => e.data.client === s.host.state.owner)).toBe(true);
    await until(() => agent.status().asks.length === 0, 10_000, 'answered asks leave Needs you');
  });
});
