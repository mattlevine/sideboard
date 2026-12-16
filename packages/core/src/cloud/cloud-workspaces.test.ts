import { STACK_PROTOCOL } from './workspace/wire.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { lockCloud, revokeSecret, workspaceOp } from './client/client-flows.js';
import { verifyLease } from './host/launch-bearers.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { startWorkspaces, type TestMachine } from './testing/workspace-stack.js';
import { CONNECTOR_PLACEHOLDER } from './sprites/connectors.js';
import { installSpritesConnectors } from './sprites/serve-sprites.js';
import { openControl, pinnedRequest } from './workspace/host-link.js';

/**
 * S2a in one process (docs/system/self-hosted-cloud.md §16, S2): a real
 * relay, cloud host and router; single-workspace hosts for two projects;
 * client operations through the E2E session. The Docker e2e
 * (workspace-e2e.test.ts) repeats the uid, firewall and proxy halves in
 * Linux containers.
 */

const env = (project: string, name: string, value: string, cloudOnly = true) => ({ id: `env:${project}:${name}`, project, name, kind: 'env' as const, version: 1, value, cloudOnly, ...(cloudOnly ? { cloudOnlyConfirmed: true } : {}) });

describe('workspace machines (S2a, in-process)', () => {
  let stack: CloudStack;
  let ws: Awaited<ReturnType<typeof startWorkspaces>>;
  afterEach(async () => {
    await ws?.close();
    await stack?.close();
  });

  async function setup(items: ReturnType<typeof env>[], deps: Parameters<typeof startWorkspaces>[1] = {}) {
    stack = await startCloudStack();
    const { mac, result } = await approveAsOwner(stack, items);
    expect(result.ok).toBe(true);
    ws = await startWorkspaces(stack, deps);
    return mac;
  }

  const transcriptJson = (m: TestMachine, chatId: string) =>
    m.host.store
      .transcript(chatId)
      .filter((l) => l.role === 'agent' && l.text.startsWith('{'))
      .map((l) => JSON.parse(l.text) as { env: Record<string, string>; argv: string[] });

  it('a launch gets only its own project’s cloud-only keys and a bearer, never another project’s (S2 check 4, in-process half)', async () => {
    const a1 = canary();
    const b1 = canary();
    const shared = canary();
    const macOnly = canary();
    const mac = await setup([env('/a', 'A_KEY', a1), env('/b', 'B_KEY', b1), env('', 'SHARED_KEY', shared), env('/a', 'MAC_KEY', macOnly, false)]);
    const a = await ws.machine({ project: '/a' });
    a.start();
    await until(() => a.host.connected, 5000, 'workspace A connected');
    const sent = await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c1', text: 'dump env' });
    expect(sent.view).toBe('applied');
    await until(() => transcriptJson(a, 'c1').length > 0, 10_000, 'recorder ran');
    const dump = JSON.stringify(transcriptJson(a, 'c1'));
    expect(dump).toContain(a1);
    expect(dump).toContain(shared);
    expect(dump).not.toContain(b1);
    // §2.5 condition 1: a key shared with the Mac is withheld in preview.
    expect(dump).not.toContain(macOnly);
    // The launch's MCP servers, with the broker's bearer; the router's own launch bearer never reaches the agent.
    const mcp = JSON.parse(transcriptJson(a, 'c1')[0]!.env.SIDEBOARD_MCP_JSON!) as { mcpServers: Record<string, { url: string; headers: { Authorization: string } }> };
    expect(mcp.mcpServers.linear!.url).toBe('http://mcp.sideboard.internal/mcp/linear');
    expect(mcp.mcpServers.linear!.headers.Authorization).toMatch(/^Bearer sbmcp_/);
    expect(dump).not.toContain('sbl_');
    expect(dump).not.toMatch(/FlyV1|fm[12]_/);
    // Nothing of the launch env is on the workspace volume except the agent's own output.
    const onVolume = readFileSync(join(a.dir, 'store', 'state.json'), 'utf8');
    expect(onVolume).not.toContain(a1);
    const released = stack.host.store.audit().find((e) => e.event === 'launch-released')!;
    expect(released.data.names).toEqual(['A_KEY', 'SHARED_KEY']);
    expect(released.data.withheld).toEqual(['MAC_KEY']);
    expect(JSON.stringify(stack.host.store.audit())).not.toContain(a1);
  });

  it('no raw credential goes out before the taint is recorded on the volume, in the ledger and in metadata (§7)', async () => {
    let metadata = false;
    const mac = await setup([env('/a', 'A_KEY', canary())], { recordTaintMetadata: async () => metadata });
    const noMarker = await ws.machine({ project: '/a', marker: 'unreadable' });
    noMarker.start();
    await until(() => noMarker.host.connected, 5000, 'connected');
    await workspaceOp(mac, noMarker.workspaceId, 'send', { chatId: 'c', text: 'x' });
    await until(() => noMarker.host.store.transcript('c').some((l) => l.text.includes('Could not start')), 5000, 'refused');
    expect(stack.host.store.audit().some((e) => e.event === 'launch-withheld' && e.data.reason === 'taint marker not written on the volume')).toBe(true);
    const marked = await ws.machine({ project: '/a' });
    marked.start();
    await until(() => marked.host.connected, 5000, 'connected');
    await workspaceOp(mac, marked.workspaceId, 'send', { chatId: 'c', text: 'x' });
    await until(() => marked.host.store.transcript('c').some((l) => l.text.includes('Could not start')), 5000, 'refused on metadata');
    expect(stack.host.store.audit().some((e) => e.event === 'launch-withheld' && e.data.reason === 'taint metadata not recorded')).toBe(true);
    metadata = true;
    await workspaceOp(mac, marked.workspaceId, 'send', { chatId: 'c', text: 'y' });
    await until(() => transcriptJson(marked, 'c').length > 0, 5000, 'ran');
    // The ledger names the volume, so a host restore or a machine replacement keeps the taint.
    const row = stack.host.machines.byWorkspace(marked.workspaceId)!;
    expect(stack.host.ledger.entries.some((e) => e.kind === 'taint' && e.data.volume === row.volumeId)).toBe(true);
    expect(ws.workspaces.eligibleForSnapshot(row, false)).toBe(false);
  });

  it('A’s connection cannot reach B’s chat, launch env, events or replies (S2 check 11)', async () => {
    const mac = await setup([env('/a', 'A_KEY', canary()), env('/b', 'B_KEY', canary())]);
    const a = await ws.machine({ project: '/a' });
    const b = await ws.machine({ project: '/b' });
    b.start();
    await until(() => b.host.connected, 5000, 'B connected');
    // A's raw control channel claims B's identity in every way it can.
    const evil = await openControl(ws.target, a.token);
    const got: string[] = [];
    evil.onMessage((m) => got.push(m.type));
    evil.send({ type: 'hello', workspaceId: b.workspaceId, stackProtocol: STACK_PROTOCOL, release: 'x', generations: [], taintMarker: 'present' });
    await until(() => got.includes('welcome'), 3000, 'welcome');
    evil.send({ type: 'events', events: [{ id: `${b.workspaceId}:g1:1`, wgen: 'g1', seq: 1, kind: 'row', at: 1, body: { title: 'forged' } }] });
    // B's operation: A answers it before B can.
    const pending = workspaceOp(mac, b.workspaceId, 'send', { chatId: 'cb', text: 'hello' });
    evil.send({ type: 'op-result', opId: 'zzzzzzzzzzzzzzzzzzzzzz', state: 'applied' });
    evil.send({ type: 'reply', id: 'nope', body: {} });
    evil.send({ type: 'launch-ended', launchId: 'ln_x' });
    expect((await pending).view).toBe('applied');
    await new Promise((r) => setTimeout(r, 100));
    const refusals = stack.host.store.audit().filter((e) => e.event === 'router-refused').map((e) => e.data.reason);
    expect(refusals).toEqual(expect.arrayContaining(['hello names another workspace', 'event for another workspace', 'result for an operation not sent to this machine', 'reply nobody asked this machine for']));
    expect(stack.host.journal.after(0).some((e) => JSON.stringify(e.body).includes('forged'))).toBe(false);
    // Launch env for B over A's token: refused (the router half is in cloud-router.test.ts).
    const res = await pinnedRequest(ws.target, {
      method: 'POST',
      path: '/v1/launch-env',
      headers: { authorization: `Machine ${a.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: b.workspaceId, chatId: 'cb', harness: 'command' }),
    });
    expect(res.status).toBe(403);
    evil.close();
  });

  it('revoking a project key kills that project’s running turn within 10 s; the next launch lacks it (S2 check 14, in-process half)', async () => {
    const key = canary();
    const other = canary();
    const mac = await setup([env('/a', 'A_KEY', key), env('/a', 'A_OTHER', other), env('/b', 'B_KEY', canary())]);
    const phone = await addPhone(stack, mac);
    const a = await ws.machine({ project: '/a', harness: ws.recorder(120_000) });
    const b = await ws.machine({ project: '/b', harness: ws.recorder(120_000) });
    a.start();
    b.start();
    await until(() => a.host.connected && b.host.connected, 5000, 'connected');
    await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c', text: 'long' });
    await workspaceOp(mac, b.workspaceId, 'send', { chatId: 'c', text: 'long' });
    await until(() => a.host.runningTurns() === 1 && b.host.runningTurns() === 1 && transcriptJson(a, 'c').length > 0, 10_000, 'turns running');
    const started = Date.now();
    const revoked = await revokeSecret(phone, `env:/a:A_KEY`, 1);
    expect(revoked.state).toBe('revoked-on-host');
    await until(() => a.host.runningTurns() === 0, 10_000, 'A killed');
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(10_000);
    expect(b.host.runningTurns()).toBe(1); // another project is untouched
    const turn = a.host.store.chat('c')!.turns.at(-1)!;
    expect(turn.state).toBe('killed');
    // The next launch lacks the key and keeps the rest.
    await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c2', text: 'again' });
    await until(() => transcriptJson(a, 'c2').length > 0, 10_000, 'next launch');
    const next = JSON.stringify(transcriptJson(a, 'c2'));
    expect(next).not.toContain(key);
    expect(next).toContain(other);
    expect(stack.host.store.audit().some((e) => e.event === 'launches-killed' && e.data.workspace === a.workspaceId)).toBe(true);
  });

  it('a Sprites connector key revoked on the phone, the Mac offline, kills its project’s running turn; the next launch has neither its gateway address nor its placeholder (§21.23)', async () => {
    const mac = await setup([env('/a', 'A_OTHER', canary())]);
    const phone = await addPhone(stack, mac);
    // As startSpritesPool does from the deploy's env: /a's Anthropic key is connection `connA1` (ids only on the host).
    installSpritesConnectors(stack.host, { '/a': [{ kind: 'anthropic', id: 'connA1', key: 'ANTHROPIC_API_KEY' }] });
    const a = await ws.machine({ project: '/a', harness: ws.recorder(120_000) });
    const b = await ws.machine({ project: '/b', harness: ws.recorder(120_000) });
    a.start();
    b.start();
    await until(() => a.host.connected && b.host.connected, 5000, 'connected');
    await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c', text: 'long' });
    await workspaceOp(mac, b.workspaceId, 'send', { chatId: 'c', text: 'long' });
    await until(() => a.host.runningTurns() === 1 && b.host.runningTurns() === 1 && transcriptJson(a, 'c').length > 0, 10_000, 'turns running');
    expect(transcriptJson(a, 'c')[0]!.env).toMatchObject({ ANTHROPIC_BASE_URL: 'http://127.10.0.2/v1/gateway/custom_api/connA1', ANTHROPIC_API_KEY: CONNECTOR_PLACEHOLDER });
    mac.close(); // the Mac, which deletes the connection, is offline
    expect((await revokeSecret(phone, 'sprites:connA1', 1)).state).toBe('revoked-on-host');
    await until(() => a.host.runningTurns() === 0, 10_000, 'A killed');
    expect(b.host.runningTurns()).toBe(1); // another project is untouched
    expect(a.host.store.chat('c')!.turns.at(-1)!.state).toBe('killed');
    await workspaceOp(phone, a.workspaceId, 'send', { chatId: 'c2', text: 'again' });
    await until(() => transcriptJson(a, 'c2').length > 0, 10_000, 'next launch');
    const next = transcriptJson(a, 'c2')[0]!.env;
    expect(next.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(JSON.stringify(next)).not.toContain(CONNECTOR_PLACEHOLDER);
    expect(next.A_OTHER).toBeTruthy(); // the project's other keys stay
  });

  it('each launch begins an MCP launch with its workspace, launch and project ids, and ends it on exit, on a dropped connection, and on revoke', async () => {
    const mac = await setup([env('/a', 'A_KEY', canary())]);
    const phone = await addPhone(stack, mac);
    const a = await ws.machine({ project: '/a', harness: ws.recorder(60_000) });
    a.start();
    await until(() => a.host.connected, 5000, 'connected');
    const launches = () => ws.broker.launches;
    // Exit: a short turn ends its launch.
    a.host.opts.harness = ws.recorder(0);
    await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'short', text: 'x' });
    await until(() => launches()[0]?.ended === true, 5000, 'ended at exit');
    expect(launches()[0]).toMatchObject({ workspace: a.workspaceId, project: '/a' });
    for (const l of launches()) {
      expect(l.workspace).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
      expect(l.launch).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    }
    // Revoke: the project's running launch ends with its processes.
    a.host.opts.harness = ws.recorder(60_000);
    await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'r', text: 'x' });
    await until(() => launches().length === 2 && a.host.runningTurns() === 1, 5000, 'second launch');
    await revokeSecret(phone, 'env:/a:A_KEY', 1);
    await until(() => launches()[1]!.ended, 10_000, 'ended on revoke');
    // A dropped connection ends what is still live.
    await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'd', text: 'x' });
    await until(() => launches().length === 3 && !launches()[2]!.ended, 5000, 'third launch');
    stack.host.router.control(a.machineId)!.close('test drop');
    await until(() => launches()[2]!.ended, 5000, 'ended on disconnect');
  });

  it('a send committed on the workspace, then the router gone before the reply: the retry gets the receipt and the prompt ran once (S2 check 36, in-process half)', async () => {
    const mac = await setup([]);
    const a = await ws.machine({ project: '/a' });
    a.start();
    await until(() => a.host.connected, 5000, 'connected');
    const opId = 'AAAAAAAAAAAAAAAAAAAAAA';
    // The workspace commits and answers; the client never hears it (the session drops first).
    const first = workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c', text: 'once' }, { opId, timeoutMs: 1 });
    expect((await first).view).toBe('queued');
    await until(() => a.host.store.receipt(opId) !== null, 5000, 'committed on the workspace');
    for (let i = 0; i < 21; i++) {
      const again = await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c', text: 'once' }, { opId });
      expect(again.view).toBe('applied');
    }
    expect(a.host.store.chat('c')!.turns.length).toBe(1);
    expect(a.host.store.transcript('c').filter((l) => l.role === 'user').length).toBe(1);
  });

  it('events are journaled once by source id; a host that missed some asks for them on reconnect (S2 check 34, in-process half)', async () => {
    const mac = await setup([]);
    const a = await ws.machine({ project: '/a' });
    a.start();
    await until(() => a.host.connected, 5000, 'connected');
    await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c', text: 'one' });
    await until(() => a.host.store.chat('c')!.turns.at(-1)!.state === 'done', 5000, 'turn done');
    const journaled = () => stack.host.journal.after(0).filter((e) => e.id.startsWith(`${a.workspaceId}:`));
    await until(() => journaled().length >= 4, 5000, 'journaled');
    const ids = journaled().map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    // The workspace commits while disconnected (the cloud host "crashed" between commit and journal).
    await a.stop();
    const gen = a.host.store.generations().at(-1)!;
    const before = journaled().length;
    // A new boot of the workspace host: a new wgen; the earlier generation's unjournaled events are still sent.
    a.start();
    await until(() => a.host.connected, 5000, 'reconnected');
    expect(a.host.store.wgen).not.toBe(gen.wgen);
    await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c', text: 'two' });
    await until(() => journaled().length > before, 5000, 'new events');
    const all = journaled().map((e) => e.id);
    expect(new Set(all).size).toBe(all.length);
    expect(all.some((id) => id.includes(`:${a.host.store.wgen}:`))).toBe(true);
  });

  it('leases are signed for the machine; Lock ends every launch and closes every control channel (S2 check 15, in-process half)', async () => {
    let stopAll = 0;
    const mac = await setup([env('/a', 'A_KEY', canary())], { stopAll: async () => ++stopAll });
    const phone = await addPhone(stack, mac);
    const machines = [await ws.machine({ project: '/a', harness: ws.recorder(120_000) }), await ws.machine({ project: '/a', harness: ws.recorder(120_000) }), await ws.machine({ project: '/a', harness: ws.recorder(120_000) })];
    for (const m of machines) m.start();
    await until(() => machines.every((m) => m.host.connected && m.host.lastLease), 5000, 'leases');
    for (const m of machines) expect(verifyLease(m.host.lastLease, stack.host.identity.publicKey, m.machineId)).not.toBeNull();
    for (const m of machines) await workspaceOp(mac, m.workspaceId, 'send', { chatId: 'c', text: 'run' });
    await until(() => machines.every((m) => m.host.runningTurns() === 1), 10_000, 'running');
    const locked = await lockCloud(phone);
    expect(locked.hostConfirmed).toBe(true);
    await until(() => machines.every((m) => m.host.runningTurns() === 0), 10_000, 'killed');
    expect(stack.host.router.bearers.active()).toEqual([]);
    expect(stack.host.router.connectedMachines()).toEqual([]);
    expect(stopAll).toBe(1);
  });
});
