import { afterEach, describe, expect, it } from 'vitest';
import { fetchWithSignIn, McpAccessWithdrawnError } from '../integrations/mcp-server-fetch.js';
import type { VaultBackend } from '../integrations/mcp-vault-backend.js';
import type { McpServerRecord } from '../store/mcp-servers.js';
import { answerCard, pushSecrets, revokeSecret } from './client/client-flows.js';
import { audits, cardFor, closeEnv, launchIn, rpcError, serverItem, setup } from './testing/mcp-env.js';
import { agentRpc } from './testing/mcp-upstream.js';

/**
 * Regression tests for the second review of #600 (S3,
 * docs/system/self-hosted-cloud.md §2.6): each fails without its fix.
 */

afterEach(closeEnv);

describe('second review of #600: destinations', { timeout: 40_000 }, () => {
  it('never sends a held call’s new credentials to its old URL: a changed destination ends the call (#1)', async () => {
    const { stack, mac, phone, origin, upA, upB, keyB } = await setup();
    const a = await launchIn('a');
    await agentRpc(origin, 'srv-a', a.bearer, 'tools/list');
    const held = agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 1 } });
    const card = await cardFor(phone, 'delete_issue', { id: 1 });
    // While it waits, the Mac moves srv-a to another URL with another key.
    expect((await pushSecrets(mac, [serverItem('srv-a', '/repo/a', upB.url, keyB, 2)])).stored).toEqual(['mcp:srv-a']);
    const answer = await held;
    expect(answer.status).toBe(403);
    expect(answer.text).toContain('address or credentials changed');
    // The person's late answer releases nothing.
    await answerCard(phone, card.askId, 'allow');
    expect(upA.keys).not.toContain(keyB);
    expect(upA.calls.some((c) => c.tool === 'delete_issue')).toBe(false);
    expect(upB.calls.some((c) => c.tool === 'delete_issue')).toBe(false);
    expect(audits(stack, 'mcp-refused').some((r) => r.data.reason === "This MCP server's address or credentials changed.")).toBe(true);
  });

  it('checks the URL against the current record right before every send (#1)', async () => {
    let record: McpServerRecord = { id: 's1', name: 's1', enabled: true, scope: { kind: 'all' }, transport: 'http', url: 'http://127.0.0.1:9/old', secretsVersion: '1' };
    const sent: string[] = [];
    const backend: VaultBackend = {
      id: 'test',
      list: () => [record],
      onChanged: () => () => {},
      allowedFor: () => true,
      staticHeaders: () => {
        // Reading the credentials is when the record moves on.
        record = { ...record, url: 'http://127.0.0.1:9/new', secretsVersion: '2' };
        sent.push('read');
        return { 'x-api-key': 'NEW' };
      },
      readOAuth: () => null,
      writeOAuth: () => null,
      markNeedsSignIn: () => {},
    };
    // The first read of the record still names the old URL; the send re-reads it and refuses.
    const err = await fetchWithSignIn('s1', 'http://127.0.0.1:9/old', { method: 'POST' }, undefined, backend).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpAccessWithdrawnError);
  });

  it('forgets a replaced or revoked server’s tool annotations: its tools fail closed until it lists them again (#4)', async () => {
    const { stack, mac, phone, origin, upA, keyA } = await setup();
    const a = await launchIn('a');
    await agentRpc(origin, 'srv-a', a.bearer, 'tools/list');
    stack.host.mcpBroker.gate.askMs = 400;
    const closeIssue = () => agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'close_issue', arguments: { id: 7 } });
    // Listed without annotations: not destructive, runs.
    expect((await closeIssue()).body?.result).toBeTruthy();

    // A new push of the server (new credential version): unknown again, so held, and with no answer it fails.
    await pushSecrets(mac, [serverItem('srv-a', '/repo/a', upA.url, keyA, 2)]);
    const b = await launchIn('a');
    const replaced = await agentRpc(origin, 'srv-a', b.bearer, 'tools/call', { name: 'close_issue', arguments: { id: 7 } });
    expect(rpcError(replaced.body)?.message).toMatch(/No one answered/);
    await agentRpc(origin, 'srv-a', b.bearer, 'tools/list');
    expect((await agentRpc(origin, 'srv-a', b.bearer, 'tools/call', { name: 'close_issue', arguments: { id: 7 } })).body?.result).toBeTruthy();

    // Revoked, then pushed again: unknown again.
    await revokeSecret(phone, 'mcp:srv-a', 2);
    await pushSecrets(mac, [serverItem('srv-a', '/repo/a', upA.url, keyA, 3)]);
    const c = await launchIn('a');
    expect(rpcError((await agentRpc(origin, 'srv-a', c.bearer, 'tools/call', { name: 'close_issue', arguments: { id: 7 } })).body)?.message).toMatch(/No one answered/);
    expect(upA.calls.filter((x) => x.tool === 'close_issue')).toHaveLength(2);
  });
});
