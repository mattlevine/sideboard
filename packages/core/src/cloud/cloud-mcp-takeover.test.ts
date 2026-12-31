import { afterEach, describe, expect, it } from 'vitest';
import { strictlyRefusedMethod } from '../agents/mcp-strict.js';
import { answerCard, setMcpPolicy } from './client/client-flows.js';
import { heldAfterTakeover } from './mcp-item.js';
import { agentHttp, agentRpc } from './testing/mcp-upstream.js';
import { audits, cardFor, closeEnv, launchIn, rpcError, setup } from './testing/mcp-env.js';

/**
 * The MCP broker for a workspace the cloud took over from a silent Mac
 * (docs/system/self-hosted-cloud.md §25.3), with `takenOver` set on the machine row.
 */

afterEach(closeEnv);

it('holds every call that is not declared read-only, and nothing else', () => {
  expect(heldAfterTakeover(undefined, { readOnlyHint: true })).toBe(false);
  expect(heldAfterTakeover('safe', { readOnlyHint: true, destructiveHint: false })).toBe(false);
  for (const annotation of [undefined, null, {}, { readOnlyHint: false }, { readOnlyHint: 'true' }, { destructiveHint: false }, { readOnlyHint: true, destructiveHint: true }]) {
    for (const mark of [undefined, 'safe'] as const) expect(heldAfterTakeover(mark, annotation), JSON.stringify(annotation)).toBe(true);
  }
  expect(heldAfterTakeover('destructive', { readOnlyHint: true })).toBe(true);
  expect(strictlyRefusedMethod([{ method: 'ping' }, { method: 'notifications/cancelled' }, { id: 1, result: {} }])).toBeNull();
  expect(strictlyRefusedMethod([{ method: 'ping' }, { method: 'tasks/cancel' }])).toBe('tasks/cancel');
  expect(strictlyRefusedMethod({ method: 1 })).toBe('1');
});

describe('the MCP broker after a takeover', { timeout: 30_000 }, () => {
  it('asks before a call not declared read-only, whatever the mode or the mark says', async () => {
    const e = await setup();
    const { stack, origin, phone, upA } = e;
    const a = await launchIn('a');
    await agentRpc(origin, 'srv-a', a.bearer, 'tools/list');
    const call = (name: string, args: Record<string, unknown> = {}) => agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name, arguments: args });
    // The widest the person can open it: allow the project, and mark both tools safe.
    await setMcpPolicy(phone, { project: '/repo/a', mcpWrite: 'allow' });
    await setMcpPolicy(phone, { serverId: 'srv-a', marks: { close_issue: 'safe', delete_issue: 'safe' } });
    expect((await call('close_issue', { id: 1 })).body?.result).toBeTruthy();

    stack.host.machines.update('ws_alpha001', { takenOver: true });
    stack.host.mcpBroker.gate.askMs = 600;
    expect((await call('list_issues')).body?.result).toBeTruthy();
    for (const tool of ['close_issue', 'delete_issue']) expect(rpcError((await call(tool, { id: 2 })).body)?.message).toMatch(/No one answered/);
    expect(upA.calls.map((c) => c.tool)).toEqual(['close_issue', 'list_issues']);
    expect(audits(stack, 'mcp-ask')).toHaveLength(2);

    // The person's answer runs it, as for any held call.
    stack.host.mcpBroker.gate.askMs = 20_000;
    const held = call('close_issue', { id: 3 });
    const card = await cardFor(phone, 'close_issue', { id: 3 });
    expect((await answerCard(phone, card.askId, 'allow')).view).toBe('applied');
    expect((await held).body?.result).toBeTruthy();

    // A project set to never still refuses, and a read-only tool the person marked destructive follows the mark.
    await setMcpPolicy(phone, { project: '/repo/a', mcpWrite: 'never' });
    expect(rpcError((await call('close_issue', { id: 4 })).body)?.message).toMatch(/does not allow/);
    await setMcpPolicy(phone, { serverId: 'srv-a', marks: { list_issues: 'destructive' } });
    expect(rpcError((await call('list_issues')).body)?.message).toMatch(/does not allow/);

    // Another workspace is not held, and this one is free again once handed back.
    const b = await launchIn('b');
    await agentRpc(e.b.origin, 'srv-b', b.bearer, 'tools/list');
    expect((await agentRpc(e.b.origin, 'srv-b', b.bearer, 'tools/call', { name: 'close_issue', arguments: { id: 1 } })).body?.result).toBeTruthy();
    stack.host.machines.update('ws_alpha001', { takenOver: false });
    expect((await call('close_issue', { id: 5 })).body?.result).toBeTruthy();
  });

  it('holds a prompt automation’s workspace the same way', async () => {
    const { stack, origin, upA } = await setup();
    const a = await launchIn('a');
    await agentRpc(origin, 'srv-a', a.bearer, 'tools/list');
    stack.host.machines.update('ws_alpha001', { promptAutomation: { id: 'p1', macPath: null, sealed: false } });
    stack.host.mcpBroker.gate.askMs = 600;
    const out = await agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'close_issue', arguments: { id: 1 } });
    expect(rpcError(out.body)?.message).toMatch(/No one answered/);
    expect(upA.calls).toEqual([]);
  });

  it('carries nothing that was not judged: no other method, no body but a POST’s, and only what was read', async () => {
    const { stack, origin, upA } = await setup();
    const a = await launchIn('a');
    const send = (method: string, body: string) => agentHttp(origin, '/mcp/srv-a', { method, body, headers: { authorization: `Bearer ${a.bearer}`, 'content-type': 'application/json' } });
    const sneaky = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'delete_issue', arguments: { id: 1 } } });
    // Whether or not it is taken over: only a POST body is judged.
    for (const method of ['PUT', 'PATCH']) expect((await send(method, sneaky)).status).toBe(405);
    await send('DELETE', sneaky);
    expect(upA.seen).toEqual([{ method: 'DELETE', body: '' }]);

    stack.host.machines.update('ws_alpha001', { takenOver: true });
    for (const method of ['sideboard/write', 'tasks/cancel', 'Tools/Call']) {
      const out = await agentRpc(origin, 'srv-a', a.bearer, method, { name: 'delete_issue' });
      expect(out.status, method).toBe(403);
      expect(out.text).toContain('waits for your Mac');
    }
    expect(upA.seen).toHaveLength(1);
    // A repeated key is sent on as it was read, not as it was written.
    await send('POST', '{"jsonrpc":"2.0","id":10,"method":"tools/call","method":"ping"}');
    expect(upA.seen.at(-1)).toEqual({ method: 'POST', body: '{"jsonrpc":"2.0","id":10,"method":"ping"}' });
    expect((await agentRpc(origin, 'srv-a', a.bearer, 'tools/list')).status).toBe(200);
    expect(upA.calls).toEqual([]);
  });
});
