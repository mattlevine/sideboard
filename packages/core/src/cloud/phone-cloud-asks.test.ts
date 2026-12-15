import { afterEach, describe, expect, it } from 'vitest';
import { PhoneAskFeed, phoneAskRetryMs, phoneAskRows } from '../../../../apps/mobile/phone-cloud-asks.ts';
import { resumeSession, workspaceOp } from './client/client-flows.js';
import { McpAskWatcher, openMcpAsks } from './client/mcp-asks.js';
import type { CloudClient } from './client/cloud-client.js';
import { until } from './testing/cloud-stack.js';
import { audits, closeEnv, launchIn, rpcError, setup } from './testing/mcp-env.js';
import { agentRpc } from './testing/mcp-upstream.js';

/**
 * The phone answers an `mcp-write` ask (docs/system/self-hosted-cloud.md
 * §2.6, S3): the phone's own feed (apps/mobile/phone-cloud-asks.ts) over the
 * phone's client library session, against a real relay and cloud host. The
 * phone's session is the enrolled phone the owner Mac added; its key signs.
 * What needs a device: the keychain read (expo-secure-store), the React Native
 * rows, and AppState stopping the feed in the background.
 */

const feeds: PhoneAskFeed[] = [];
afterEach(async () => {
  for (const f of feeds.splice(0)) f.stop();
  await closeEnv();
});

function feedFor(phone: CloudClient, everyMs = 150): PhoneAskFeed {
  const feed = new PhoneAskFeed(async () => {
    await resumeSession(phone);
    return phone;
  }, everyMs);
  feeds.push(feed);
  return feed;
}

describe('the phone’s mcp-write asks', { timeout: 40_000 }, () => {
  it('fetches the open cards when it connects, refreshes while running, and answers with the phone’s key', async () => {
    const { stack, origin, phone, upA } = await setup();
    const a = await launchIn('a');
    await agentRpc(origin, 'srv-a', a.bearer, 'tools/list');

    // An ask raised before the phone connects is there as soon as it does.
    const first = agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 1 } });
    await until(() => stack.host.mcpBroker.gate.held.length === 1, 5000, 'held');
    phone.close();
    const feed = feedFor(phone);
    const seen: number[] = [];
    feed.subscribe((asks) => seen.push(asks.length));
    await feed.start();
    expect(feed.current()).toHaveLength(1);
    const [row] = phoneAskRows(feed.current());
    expect(row).toMatchObject({ title: 'Allow delete_issue on issues-srv-a?', detail: '{"id":1}', meta: 'Cloud workspace ws_alpha001 · srv-a · delete_issue' });

    expect(await feed.answer(row!.askId, 'allow')).toEqual({ ok: true, message: 'Allowed.' });
    expect((await first).body?.result).toBeTruthy();
    await feed.refreshNow();
    expect(feed.current()).toEqual([]);

    // A new ask while it runs arrives by itself; Deny is signed too.
    const second = agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 2 } });
    await until(() => feed.current().length === 1, 5000, 'refreshed');
    expect(await feed.answer(feed.current()[0]!.askId, 'deny')).toEqual({ ok: true, message: 'Denied.' });
    expect(rpcError((await second).body)?.message).toMatch(/did not allow/);
    expect(upA.calls.filter((c) => c.tool === 'delete_issue')).toHaveLength(1);

    const answers = audits(stack, 'card-answered').filter((e) => e.data.kind === 'mcp-write');
    expect(answers.map((e) => [e.data.decision, e.data.client])).toEqual([
      ['allow', phone.device.publicKey],
      ['deny', phone.device.publicKey],
    ]);
    expect(phone.device.publicKey).not.toBe(stack.host.state.owner);
    expect(seen).toContain(1);
  });

  it('stops refreshing when stopped (the app in the background) and fetches again on start', async () => {
    const { stack, origin, phone } = await setup();
    const a = await launchIn('a');
    await agentRpc(origin, 'srv-a', a.bearer, 'tools/list');
    const feed = feedFor(phone);
    await feed.start();
    expect(feed.current()).toEqual([]);
    feed.stop();
    void agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 3 } }).catch(() => null);
    await until(() => stack.host.mcpBroker.gate.held.length === 1, 5000, 'held');
    await new Promise((r) => setTimeout(r, 600));
    expect(feed.current()).toEqual([]);
    expect(await feed.answer('mcp-0', 'allow')).toMatchObject({ ok: false });
    await feed.start();
    expect(feed.current().map((x) => x.detail)).toEqual(['{"id":3}']);
  });

  it('shows nothing and answers nothing on a phone that is not on a cloud host', async () => {
    const feed = new PhoneAskFeed(async () => null, 100);
    feeds.push(feed);
    await feed.start();
    expect(feed.current()).toEqual([]);
    expect(await feed.answer('mcp-1', 'allow')).toEqual({ ok: false, message: 'Your cloud host is not connected.' });
  });
  it('retries a connect that failed, with bounded backoff, until it gets the cards (second review, #6)', async () => {
    const { stack, origin, phone } = await setup();
    const a = await launchIn('a');
    await agentRpc(origin, 'srv-a', a.bearer, 'tools/list');
    void agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 4 } }).catch(() => null);
    await until(() => stack.host.mcpBroker.gate.held.length === 1, 5000, 'held');
    let tries = 0;
    const feed = new PhoneAskFeed(
      async () => {
        tries++;
        if (tries <= 2) throw new Error('relay unreachable');
        await resumeSession(phone);
        return phone;
      },
      150,
      { firstMs: 20, maxMs: 80 },
    );
    feeds.push(feed);
    await feed.start();
    expect(feed.connected).toBe(false);
    await until(() => feed.current().length === 1, 5000, 'connected on a retry');
    expect(tries).toBe(3);
    expect([0, 1, 2, 3, 10, 40].map((n) => phoneAskRetryMs(n))).toEqual([2000, 4000, 8000, 16000, 60000, 60000]);
  });

  it('connects at once when the phone is added, instead of waiting for the next retry (second review, #6)', async () => {
    const { phone } = await setup();
    let enrolled = false;
    const feed = new PhoneAskFeed(async () => (enrolled ? (await resumeSession(phone), phone) : null), 150, { firstMs: 60_000, maxMs: 60_000 });
    feeds.push(feed);
    await feed.start();
    expect(feed.connected).toBe(false);
    enrolled = true;
    await feed.restart();
    expect(feed.connected).toBe(true);
  });
  it('after a real workspace turn, a new mcp-write card still reaches both the desktop and the phone feed (second review, #2)', async () => {
    const e = await setup();
    const { stack, phone, mac } = e;
    // The desktop's view: the owner Mac's client with the same watcher MacCloudAgent runs (cloud/client/mcp-asks.ts).
    const desktop = new McpAskWatcher(() => mac, () => {}, 150);
    desktop.start();
    const feed = feedFor(phone);
    await feed.start();

    // A real turn on workspace A, through S2's send, router and workspace host: its events are journaled under workspace source ids.
    e.a.machine.start();
    await until(() => e.a.machine.host.connected, 5000, 'workspace A connected');
    expect((await workspaceOp(mac, 'ws_alpha001', 'send', { chatId: 'turn', text: 'a normal turn' })).view).toBe('applied');
    await until(() => stack.host.journal.after(0).some((j) => j.id.startsWith('ws_alpha001:')), 10_000, 'workspace events journaled');
    // Both clients catch up past those entries and keep their sessions (the turn may still be journaling more).
    const lastWorkspaceEntry = Math.max(...stack.host.journal.after(0).filter((j) => j.id.startsWith('ws_alpha001:')).map((j) => j.seq));
    // Each catches up on its own tick (a direct tick can land while one is in flight and return early).
    await until(() => (phone.state.cursor?.seq ?? 0) >= lastWorkspaceEntry, 10_000, 'the phone caught up past the turn');
    await until(() => (mac.state.cursor?.seq ?? 0) >= lastWorkspaceEntry, 10_000, 'the desktop caught up past the turn');
    expect(phone.role).not.toBeNull();
    expect(mac.role).not.toBeNull();

    // Then a destructive call is held: its card reaches both.
    const a = await launchIn('a');
    await agentRpc(e.a.origin, 'srv-a', a.bearer, 'tools/list');
    void agentRpc(e.a.origin, 'srv-a', a.bearer, 'tools/call', { name: 'delete_issue', arguments: { id: 9 } }).catch(() => null);
    await until(() => feed.current().some((x) => x.detail === '{"id":9}'), 10_000, 'the phone feed got the card');
    await until(() => openMcpAsks(mac).some((x) => x.detail === '{"id":9}'), 10_000, 'the desktop got the card');
    desktop.stop();
  });
  it('does not start in the background when the enrollment reply arrives late (follow-up review, #6 note)', async () => {
    let opens = 0;
    const feed = new PhoneAskFeed(async () => (opens++, null), 150, { firstMs: 60_000, maxMs: 60_000 });
    feeds.push(feed);
    await feed.start();
    expect(opens).toBe(1);
    feed.stop(); // the app went to the background
    await feed.restartIfRunning(); // the owner Mac's reply lands now
    expect(opens).toBe(1);
    await feed.start(); // back in the foreground: it connects
    expect(opens).toBe(2);
    await feed.restartIfRunning(); // while running, an enrollment reconnects at once
    expect(opens).toBe(3);
  });
});
