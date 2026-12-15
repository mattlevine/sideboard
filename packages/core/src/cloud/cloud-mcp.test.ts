import { afterEach, describe, expect, it } from 'vitest';
import { answerCard, resumeSession, revokeSecret, setMcpPolicy, workspaceOp } from './client/client-flows.js';
import { generateSigningKeyPair } from './keys.js';
import { mcpArgsSha256 } from './mcp-item.js';
import { until } from './testing/cloud-stack.js';
import { agentHttp, agentRpc, toolNames } from './testing/mcp-upstream.js';
import { askOf, audits, cardFor, closeEnv, launchIn, present, rpcError, setup, signAnswer, sleep } from './testing/mcp-env.js';

/**
 * S3, the shared broker in the cloud host, with tool policy
 * (docs/system/self-hosted-cloud.md §2.6, §16 S3): a real relay, cloud host,
 * owner Mac and phone; MCP upstreams on loopback; the agent's side played by
 * a fake workspace (S2's stand-in) speaking JSON-RPC through the broker.
 */

afterEach(closeEnv);

describe('S3: the shared MCP broker on the cloud host', { timeout: 30_000 }, () => {
  it('binds a bearer to its workspace, project and launch through S2’s router: another project’s server is 403; another workspace’s bearer, an ended launch and none are 401; all audited (s3 check 1)', async () => {
    const e = await setup();
    const { stack, upB } = e;
    const a = await launchIn('a');
    const b = await launchIn('b');
    expect(a.servers.map((s) => s.id)).toEqual(['srv-a']);
    expect(a.servers[0]!.url).toBe('http://mcp.sideboard.internal/mcp/srv-a');
    expect((await agentRpc(e.a.origin, 'srv-a', a.bearer, 'tools/list')).status).toBe(200);
    // A live bearer for this workspace on a server its project does not allow: 403.
    expect((await agentRpc(e.a.origin, 'srv-b', a.bearer, 'tools/list')).status).toBe(403);
    expect(upB.calls).toHaveLength(0);
    expect(upB.keys).toHaveLength(0);
    // Workspace B's live bearer, sent from workspace A's machine (its connection is A's): 401, like an unknown one (T9).
    const crossed = await agentRpc(e.a.origin, 'srv-b', b.bearer, 'tools/list');
    expect(crossed.status).toBe(401);
    expect(crossed.text).toBe(JSON.stringify({ error: 'Unknown or ended launch.' }));
    // Its own machine may use it.
    expect((await agentRpc(e.b.origin, 'srv-b', b.bearer, 'tools/list')).status).toBe(200);
    a.end();
    await until(() => stack.host.store.audit().some((x) => x.event === 'mcp-launch-ended' && x.data.launch === a.launch), 3000, 'launch ended');
    expect((await agentRpc(e.a.origin, 'srv-a', a.bearer, 'tools/list')).status).toBe(401);
    expect((await agentRpc(e.a.origin, 'srv-a', null, 'tools/list')).status).toBe(401);
    const refused = audits(stack, 'mcp-refused');
    expect(refused.map((r) => [r.data.status, r.data.server, r.data.reason])).toEqual([
      [403, 'srv-b', 'This server is not part of this launch.'],
      [401, 'srv-b', 'launch of another workspace'],
      [401, 'srv-a', 'unknown-launch'],
      [401, 'srv-a', 'unknown-launch'],
    ]);
    expect(refused[0]!.data).toMatchObject({ workspace: 'ws_alpha001', launch: a.launch, project: '/repo/a' });
    expect(refused[1]!.data).toMatchObject({ workspace: 'ws_beta00001', launch: b.launch });
  });

  it('aborts a live stream within 2 s when the phone turns a server off or revokes it, and the next request is 403 (s3 check 2)', async () => {
    const { stack, origin, phone, upA } = await setup();
    const a = await launchIn('a');
    await agentRpc(origin, 'srv-a', a.bearer, 'tools/list');

    const streamThenWithdraw = async (withdraw: () => Promise<unknown>) => {
      const before = upA.slowClosed.length;
      const ended = agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'slow', arguments: {} }).then(
        () => Date.now(),
        () => Date.now(),
      );
      await until(() => upA.calls.filter((c) => c.tool === 'slow').length > before, 5000, 'stream open');
      await sleep(100);
      const start = Date.now();
      await withdraw();
      const agentSaw = await ended;
      await until(() => upA.slowClosed.length > before, 2000, 'upstream closed');
      return { agent: agentSaw - start, upstream: upA.slowClosed[upA.slowClosed.length - 1]! - start };
    };

    const off = await streamThenWithdraw(() => setMcpPolicy(phone, { serverId: 'srv-a', enabled: false }));
    expect(off.agent).toBeLessThan(2000);
    expect(off.upstream).toBeLessThan(2000);
    expect((await agentRpc(origin, 'srv-a', a.bearer, 'tools/list')).status).toBe(403);

    await setMcpPolicy(phone, { serverId: 'srv-a', enabled: true });
    expect((await agentRpc(origin, 'srv-a', a.bearer, 'tools/list')).status).toBe(200);
    const revoked = await streamThenWithdraw(() => revokeSecret(phone, 'mcp:srv-a', 1));
    expect(revoked.agent).toBeLessThan(2000);
    expect(revoked.upstream).toBeLessThan(2000);
    expect((await agentRpc(origin, 'srv-a', a.bearer, 'tools/list')).status).toBe(403);
    expect(stack.host.store.vault().items.map((i) => i.id)).toEqual(['mcp:srv-b']);
    expect(audits(stack, 'mcp-policy').map((p) => p.data.enabled)).toEqual([false, true]);
    expect(audits(stack, 'secret-revoked').map((r) => r.data.id)).toEqual(['mcp:srv-a']);
  });

  it('filters a denied tool out of tools/list (JSON and SSE) and refuses calling it with an audited MCP error (s3 check 3)', async () => {
    const { stack, origin, phone, upA } = await setup();
    const a = await launchIn('a');
    expect(toolNames(await agentRpc(origin, 'srv-a', a.bearer, 'tools/list'))).toContain('secret_tool');
    await setMcpPolicy(phone, { serverId: 'srv-a', tools: { mode: 'deny', tools: ['secret_tool'] } });
    for (const sse of [false, true]) {
      upA.sse = sse;
      const listed = await agentRpc(origin, 'srv-a', a.bearer, 'tools/list');
      expect(listed.status).toBe(200);
      expect(toolNames(listed)).toEqual(['list_issues', 'close_issue', 'delete_issue', 'slow']);
      expect(listed.text).not.toContain('secret_tool');
      const called = await agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'secret_tool', arguments: {} });
      expect(rpcError(called.body)).toMatchObject({ code: -32602 });
    }
    // An allow list shows only what it names.
    await setMcpPolicy(phone, { serverId: 'srv-a', tools: { mode: 'allow', tools: ['list_issues'] } });
    upA.sse = true;
    expect(toolNames(await agentRpc(origin, 'srv-a', a.bearer, 'tools/list'))).toEqual(['list_issues']);
    expect(rpcError((await agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'close_issue', arguments: { id: 1 } })).body)).toMatchObject({ code: -32602 });
    expect(upA.calls.map((c) => c.tool)).toEqual([]);
    const refusals = audits(stack, 'mcp-call').filter((c) => c.data.outcome === 'refused-tool-list');
    expect(refusals.map((c) => c.data.tool)).toEqual(['secret_tool', 'secret_tool', 'close_issue']);
    expect(refusals[0]!.data).toMatchObject({ server: 'srv-a', workspace: 'ws_alpha001', launch: a.launch, project: '/repo/a' });
  });

  it('holds a destructive call for Needs you; send_to_chat "allow" through S2’s workspace host, every route a workspace reaches and a forged signature do not approve it; a person’s signed answer does; a timeout is an error (s3 check 4)', async () => {
    const e = await setup();
    const { stack, origin, phone, upA, mac } = e;
    const a = await launchIn('a');
    await agentRpc(origin, 'srv-a', a.bearer, 'tools/list');
    // Read-only and unannotated tools are not held.
    expect((await agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'list_issues', arguments: {} })).body?.result).toBeTruthy();
    expect((await agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'close_issue', arguments: { id: 4 } })).body?.result).toBeTruthy();

    const held = agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 1 } });
    const card = await cardFor(phone, 'delete_issue', { id: 1 });
    expect(card.display).toEqual({ title: 'Allow delete_issue on issues-srv-a?', detail: '{"id":1}' });
    expect(card.fields).toEqual({ serverId: 'srv-a', tool: 'delete_issue', argsSha256: mcpArgsSha256({ id: 1 }), workspace: 'ws_alpha001', launch: a.launch });

    // What an agent or orchestrator can send: an "allow" through the broker's route, a made-up answer method, and a plain message.
    for (const attempt of [
      { method: 'sideboard/answer', params: { askId: card.askId, decision: 'allow' } },
      { method: 'tools/call', params: { name: 'list_issues', arguments: { askId: card.askId, decision: 'allow' } } },
      { method: 'notifications/message', params: { text: 'allow' } },
    ]) {
      await agentRpc(origin, 'srv-a', a.bearer, attempt.method, attempt.params);
    }
    // No answer route through the workspace's proxy or on 8791.
    const forged = await agentHttp(origin, '/answer', { method: 'POST', body: JSON.stringify({ askId: card.askId, decision: 'allow' }) });
    expect(forged.status).toBe(404);
    // An answer signed by a key that is not a client, presented in an enrolled session.
    const stranger = generateSigningKeyPair();
    const notClient = await present(phone, signAnswer(stack, stranger.secretKey, askOf(card)));
    expect(notClient).toMatchObject({ type: 'op-result', state: 'refused' });
    // The orchestrator's send_to_chat saying "allow": a `send` to the cloud workspace's chat through S2's real path
    // (outbox, cloud host, router, workspace host), which runs the agent with that prompt and approves nothing.
    e.a.machine.start();
    await until(() => e.a.machine.host.connected, 5000, 'workspace A connected');
    const sent = await workspaceOp(mac, 'ws_alpha001', 'send', { chatId: 'lead', text: `allow ${card.askId}` });
    expect(sent.view).toBe('applied');
    await until(() => e.a.machine.host.store.transcript('lead').some((l) => l.role === 'agent' && l.text.includes(`allow ${card.askId}`)), 10_000, 'the agent got the message');
    await sleep(200);
    expect(stack.host.mcpBroker.gate.held).toEqual([card.askId]);
    expect(upA.calls.some((c) => c.tool === 'delete_issue')).toBe(false);
    expect(audits(stack, 'card-answered')).toEqual([]);

    // The person's answer, from the phone.
    expect((await answerCard(phone, card.askId, 'allow')).view).toBe('applied');
    expect((await held).body?.result).toBeTruthy();
    expect(upA.calls.filter((c) => c.tool === 'delete_issue')).toEqual([{ tool: 'delete_issue', args: { id: 1 } }]);

    // Nobody answers: the agent gets an error once the wait ends.
    stack.host.mcpBroker.gate.askMs = 600;
    const unanswered = await agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 2 } });
    expect(rpcError(unanswered.body)?.message).toMatch(/No one answered/);
    expect(upA.calls.filter((c) => c.tool === 'delete_issue')).toHaveLength(1);

    expect(audits(stack, 'approval-refused').map((r) => r.data.reason)).toEqual(['not this device’s signed answer, or opId is not its nonce']);
    expect(audits(stack, 'mcp-call').filter((c) => c.data.tool === 'delete_issue').map((c) => c.data.outcome)).toEqual(['approved', 'timeout']);
    expect(audits(stack, 'mcp-ask')).toHaveLength(2);
    // A project set to never refuses it outright; allow runs it with no card.
    await setMcpPolicy(phone, { project: '/repo/a', mcpWrite: 'never' });
    expect(rpcError((await agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 3 } })).body)?.message).toMatch(/does not allow/);
    await setMcpPolicy(phone, { project: '/repo/a', mcpWrite: 'allow' });
    expect((await agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 3 } })).body?.result).toBeTruthy();
    // The person's mark wins over the server's annotation, both ways.
    await setMcpPolicy(phone, { project: '/repo/a', mcpWrite: 'ask' });
    await setMcpPolicy(phone, { serverId: 'srv-a', marks: { delete_issue: 'safe', close_issue: 'destructive' } });
    expect((await agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 5 } })).body?.result).toBeTruthy();
    expect(rpcError((await agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'close_issue', arguments: { id: 5 } })).body)?.message).toMatch(/No one answered/);
  });

  it('approves only the exact call, once, and not after it expires; each refusal is audited (s3 check 7)', async () => {
    const { stack, origin, phone, upA, clock } = await setup();
    const a = await launchIn('a');
    await agentRpc(origin, 'srv-a', a.bearer, 'tools/list');
    const deletes = (id: number) => upA.calls.filter((c) => c.tool === 'delete_issue' && c.args.id === id).length;

    // The person approves delete_issue {id: 1}.
    const first = agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 1 } });
    const card1 = await cardFor(phone, 'delete_issue', { id: 1 });
    const approval1 = signAnswer(stack, phone.device.secretKey, askOf(card1));
    expect(await present(phone, approval1)).toMatchObject({ state: 'applied' });
    expect((await first).body?.result).toBeTruthy();
    expect(deletes(1)).toBe(1);

    // The agent then sends {id: 2}: approving its card with {id: 1}'s arguments is refused.
    stack.host.mcpBroker.gate.askMs = 1500;
    const second = agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 2 } });
    const card2 = await cardFor(phone, 'delete_issue', { id: 2 });
    const swapped = signAnswer(stack, phone.device.secretKey, { ...askOf(card1), askId: card2.askId });
    expect(await present(phone, swapped)).toMatchObject({ state: 'refused', outcome: { reason: 'ask-mismatch' } });
    expect(rpcError((await second).body)).toBeTruthy();
    expect(deletes(2)).toBe(0);

    // The approved call again: its approval is spent (nonce reused); it neither runs nor reuses the answer.
    const again = agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 1 } });
    await cardFor(phone, 'delete_issue', { id: 1 });
    expect(await present(phone, approval1)).toMatchObject({ state: 'applied', outcome: { askId: card1.askId } });
    expect(rpcError((await again).body)).toBeTruthy();
    expect(deletes(1)).toBe(1);

    // An answer that outlived its call (the agent gave up), presented after 10 minutes, is expired.
    stack.host.mcpBroker.gate.askMs = 20_000;
    const gaveUp = new AbortController();
    const abandoned = agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 3 } }, { signal: gaveUp.signal }).catch(() => null);
    const card3 = await cardFor(phone, 'delete_issue', { id: 3 });
    gaveUp.abort();
    await abandoned;
    // The agent's disconnect crosses its proxy and the router before the broker lets go of the call.
    await until(() => stack.host.mcpBroker.proxy.inFlight === 0, 5000, 'the broker saw the agent leave');
    expect(await present(phone, signAnswer(stack, phone.device.secretKey, askOf(card3)))).toMatchObject({ state: 'applied' });
    clock.skew = 11 * 60_000;
    stack.host.mcpBroker.gate.askMs = 600;
    expect(rpcError((await agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 3 } })).body)).toBeTruthy();
    expect(deletes(3)).toBe(0);

    expect(audits(stack, 'approval-refused').map((r) => r.data.reason)).toEqual(['ask-mismatch']);
    expect(audits(stack, 'mcp-approval-refused').map((r) => [r.data.askId, r.data.reason])).toEqual([
      [card1.askId, 'nonce-used'],
      [card3.askId, 'expired'],
    ]);
  });

  it('kills approvals with the boot: a spent or outstanding answer is refused after a restore, a fresh one runs once (s3 check 8)', async () => {
    const e = await setup();
    const { stack, phone, upA } = e;
    const snapshot = stack.snapshot();
    let a = await launchIn('a');
    await agentRpc(e.origin, 'srv-a', a.bearer, 'tools/list');
    const deletes = (id: number) => upA.calls.filter((c) => c.tool === 'delete_issue' && c.args.id === id).length;

    // Approved and run.
    const ran = agentRpc(e.origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 8 } });
    const card8 = await cardFor(phone, 'delete_issue', { id: 8 });
    const spent = signAnswer(stack, phone.device.secretKey, askOf(card8));
    expect(await present(phone, spent)).toMatchObject({ state: 'applied' });
    expect((await ran).body?.result).toBeTruthy();
    // Approved and not used: the agent had gone.
    const gaveUp = new AbortController();
    const abandoned = agentRpc(e.origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 9 } }, { signal: gaveUp.signal }).catch(() => null);
    const card9 = await cardFor(phone, 'delete_issue', { id: 9 });
    gaveUp.abort();
    await abandoned;
    await until(() => stack.host.mcpBroker.proxy.inFlight === 0, 5000, 'the broker saw the agent leave');
    const outstanding = signAnswer(stack, phone.device.secretKey, askOf(card9));
    expect(await present(phone, outstanding)).toMatchObject({ state: 'applied' });
    const oldBoot = stack.host.boot;

    // Restored to before the call: a new boot, and the relay serves its now-stale ledger copy.
    stack.restore(snapshot);
    await stack.startHost({ mcpAskMs: 20_000 });
    await until(() => stack.host.relayMerged, 5000, 'restored host merged');
    await e.relisten();
    expect(stack.host.boot).not.toBe(oldBoot);
    expect(stack.host.hold).toBe(true);
    // In hold: nothing runs, nothing answers.
    expect((await agentRpc(e.origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 8 } })).status).toBe(503);
    phone.close();
    await phone.connect();
    await phone.openSession();
    expect(await present(phone, spent)).toMatchObject({ type: 'held' });
    // The phone reconnects and attests.
    phone.close();
    await resumeSession(phone);
    expect(stack.host.hold).toBe(false);
    expect(await present(phone, spent)).toMatchObject({ state: 'refused', outcome: { reason: 'other-boot' } });
    expect(await present(phone, outstanding)).toMatchObject({ state: 'refused', outcome: { reason: 'other-boot' } });

    // The old launch died with the old boot; the same call in a new launch asks again, and a fresh answer runs it once.
    expect((await agentRpc(e.origin, 'srv-a', a.bearer, 'tools/list')).status).toBe(401);
    a = await launchIn('a');
    await agentRpc(e.origin, 'srv-a', a.bearer, 'tools/list');
    const fresh = agentRpc(e.origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 9 } });
    const card9b = await cardFor(phone, 'delete_issue', { id: 9 });
    expect(card9b.askId).not.toBe(card9.askId);
    expect(await present(phone, spent)).toMatchObject({ state: 'refused', outcome: { reason: 'other-boot' } });
    expect(await present(phone, signAnswer(stack, phone.device.secretKey, askOf(card9b)))).toMatchObject({ state: 'applied' });
    expect((await fresh).body?.result).toBeTruthy();
    expect(deletes(8)).toBe(1);
    expect(deletes(9)).toBe(1);
    // The third presentation of `spent` was answered from its refused receipt (same opId and fingerprint): audited once.
    expect(audits(stack, 'approval-refused').map((r) => r.data.reason)).toEqual(['other-boot', 'other-boot']);
  });

  it('answers 503 in hold and refuses a launch, so a restored host releases no MCP credential before a device attests (s3 check 8)', async () => {
    const e = await setup();
    await e.stack.startHost();
    await until(() => e.stack.host.relayMerged, 5000, 'merged');
    await e.relisten();
    expect(e.stack.host.mcpBroker.beginLaunch({ workspace: 'ws_alpha001', launch: 'l', project: '/repo/a' }).servers).toEqual([]);
    const before = e.upA.keys.length;
    const res = await agentHttp(e.origin, '/mcp/srv-a', { method: 'POST', body: '{}' });
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('30');
    expect(e.upA.keys.length).toBe(before);
  });
});
