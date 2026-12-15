import { afterEach, describe, expect, it } from 'vitest';
import { answerCard, pushSecrets, setMcpPolicy } from './client/client-flows.js';
import { audits, cardFor, closeEnv, launchIn, rpcError, serverItem, setup } from './testing/mcp-env.js';
import { agentRpc } from './testing/mcp-upstream.js';
import type { ApprovalPayload } from './approvals.js';
import { McpWriteGate, type McpWriteCall } from './host/mcp-write-gate.js';

/**
 * Regression tests for the follow-up review of #600 (S3,
 * docs/system/self-hosted-cloud.md §2.6): each fails without its fix.
 */

afterEach(closeEnv);

describe('follow-up review of #600: approvals and destinations', { timeout: 40_000 }, () => {
  it('never lets an approval for the old server authorize its replacement: the card is withdrawn, and the retry asks again (#1)', async () => {
    const { stack, mac, phone, origin, upB, keyB } = await setup();
    const a = await launchIn('a');
    await agentRpc(origin, 'srv-a', a.bearer, 'tools/list');
    const held = agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 1 } });
    const card = await cardFor(phone, 'delete_issue', { id: 1 });
    // srv-a is replaced: another URL, another key.
    await pushSecrets(mac, [serverItem('srv-a', '/repo/a', upB.url, keyB, 2)]);
    expect((await held).status).toBe(403);
    // The person approves the card they still see.
    const late = await answerCard(phone, card.askId, 'allow');
    expect(late.view).not.toBe('applied');
    // The same call again, on the replacement: a new Ask, and with no answer it never runs.
    stack.host.mcpBroker.gate.askMs = 800;
    const b = await launchIn('a');
    await agentRpc(origin, 'srv-a', b.bearer, 'tools/list');
    const again = await agentRpc(origin, 'srv-a', b.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 1 } });
    expect(rpcError(again.body)?.message).toMatch(/No one answered/);
    expect(upB.calls.some((c) => c.tool === 'delete_issue')).toBe(false);
    expect(audits(stack, 'mcp-ask-withdrawn').map((e) => e.data.askId)).toEqual([card.askId]);
    expect(audits(stack, 'mcp-ask')).toHaveLength(2);
  });

  it('drops an outstanding approval when its server changes before the retry (#1)', async () => {
    const { stack, mac, phone, origin, upA, keyA } = await setup();
    const a = await launchIn('a');
    await agentRpc(origin, 'srv-a', a.bearer, 'tools/list');
    // The agent gives up; the person approves afterwards: an outstanding approval.
    const gaveUp = new AbortController();
    const abandoned = agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 2 } }, { signal: gaveUp.signal }).catch(() => null);
    const card = await cardFor(phone, 'delete_issue', { id: 2 });
    gaveUp.abort();
    await abandoned;
    await new Promise((r) => setTimeout(r, 200));
    expect((await answerCard(phone, card.askId, 'allow')).view).toBe('applied');
    // The server is re-pushed (same URL, new credential version) before the retry.
    await pushSecrets(mac, [serverItem('srv-a', '/repo/a', upA.url, keyA, 2)]);
    stack.host.mcpBroker.gate.askMs = 800;
    const b = await launchIn('a');
    await agentRpc(origin, 'srv-a', b.bearer, 'tools/list');
    const retry = await agentRpc(origin, 'srv-a', b.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 2 } });
    expect(rpcError(retry.body)?.message).toMatch(/No one answered/);
    expect(upA.calls.some((c) => c.tool === 'delete_issue')).toBe(false);
    expect(audits(stack, 'mcp-approval-refused').some((e) => e.data.askId === card.askId && e.data.reason === 'destination-changed')).toBe(true);
  });
  it('checks an approval’s destination when it is used, even without a retarget (#1, the gate on its own)', async () => {
    const audit: string[] = [];
    const gate = new McpWriteGate({ boot: 'b'.repeat(43), now: () => 1_000, audit: (e, d) => audit.push(`${e}:${String(d.reason ?? '')}`), raiseCard: () => {}, resolveCard: () => {} }, 60_000);
    const call: McpWriteCall = { serverId: 's', serverName: 's', tool: 'delete', argsSha256: 'h', argsSummary: '{}', workspace: 'ws_alpha001', launch: 'l', destination: 'old' };
    const gaveUp = new AbortController();
    const first = gate.request(call, gaveUp.signal);
    const askId = gate.held[0]!;
    gaveUp.abort();
    expect(await first).toMatchObject({ ok: false, outcome: 'abandoned' });
    const payload = { v: 1, kind: 'mcp-write', askId, serverId: 's', tool: 'delete', argsSha256: 'h', workspace: 'ws_alpha001', launch: 'l', host: 'h', boot: 'b'.repeat(43), decision: 'allow', expiresAt: 600_000, nonce: 'n'.repeat(22) } as unknown as ApprovalPayload;
    gate.answered(askId, payload, 'signer');
    // The same call, to another destination: the outstanding approval does not cover it.
    const moved = new AbortController();
    const retry = gate.request({ ...call, destination: 'new' }, moved.signal);
    expect(gate.held).toHaveLength(1);
    moved.abort();
    expect(await retry).toMatchObject({ ok: false, outcome: 'abandoned' });
    expect(audit).toContain('mcp-approval-refused:destination-changed');
    // The stale approval is dropped, so even the old destination asks again now.
    const back = new AbortController();
    const again = gate.request(call, back.signal);
    expect(gate.held).toHaveLength(2);
    back.abort();
    expect(await again).toMatchObject({ ok: false, outcome: 'abandoned' });
    gate.endAll();
  });
});

describe('third review of #600: the host checks the policy version a change was reviewed against', { timeout: 40_000 }, () => {
  it('refuses an mcp-policy operation whose base is not the current policy, from any device, and audits it (#2)', async () => {
    const { stack, phone } = await setup();
    const v0 = stack.host.mcpBroker.policyView().version;
    expect(await setMcpPolicy(phone, { serverId: 'srv-a', tools: { mode: 'deny', tools: ['delete_issue'] }, base: v0 })).toMatchObject({ view: 'applied' });
    const v1 = stack.host.mcpBroker.policyView().version;
    expect(v1).not.toBe(v0);
    // Reviewed against v0, landing after v1: refused, nothing applied.
    expect(await setMcpPolicy(phone, { serverId: 'srv-a', tools: { mode: 'all' }, base: v0 })).toMatchObject({ view: 'refused', reason: 'policy changed, review again' });
    expect(stack.host.mcpBroker.policyView().servers.find((s) => s.id === 'srv-a')!.tools).toEqual({ mode: 'deny', tools: ['delete_issue'] });
    expect(audits(stack, 'mcp-policy-refused')).toHaveLength(1);
  });
});
