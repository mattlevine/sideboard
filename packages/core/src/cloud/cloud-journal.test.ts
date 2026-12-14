import { afterEach, describe, expect, it } from 'vitest';
import { approveCloudHost, pushSecrets, resumeSession, type PushItem } from './client/client-flows.js';
import { MemoryClientStore, OUTBOX_TEXT, outboxStatus } from './client/client-state.js';
import { sendQueued } from './client/client-outbox.js';
import type { CloudClient } from './client/cloud-client.js';
import { ledgerApplied } from './host-ledger.js';
import { effectiveLogHash } from './revocation-log.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { MitmRelay } from './testing/mitm-relay.js';

/**
 * The §19.1 changes to S1 (#598's addendum): the host journal with cursors
 * (R1), the outbox with `sendId` (R2), log kinds on the host (R3), and the
 * hold signal (R4). The production client against a real host and relay; a
 * MITM where the check needs the relay to misbehave.
 */

function item(id: string): PushItem {
  return { id, project: '/repo', name: id, kind: 'env', version: 1, value: canary(), cloudOnly: true };
}

function recordSeqs(client: CloudClient): { seqs: number[]; snapshots: number[] } {
  const seen = { seqs: [] as number[], snapshots: [] as number[] };
  const emit = client.emit.bind(client);
  client.emit = (event) => {
    if (event.kind === 'journal') {
      seen.seqs.push(...event.seqs);
      if (event.head !== null) seen.snapshots.push(event.head);
    }
    emit(event);
  };
  return seen;
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const auditOf = (stack: CloudStack, id: string) => stack.host.store.audit().filter((e) => JSON.stringify(e.data).includes(`"${id}"`));

describe('journal, cursors and the outbox (§19.1)', () => {
  let stack: CloudStack;
  let mitm: MitmRelay | null = null;
  afterEach(async () => {
    await mitm?.close();
    mitm = null;
    await stack?.close();
  });

  it('resumes with a cursor: exactly the missing entries in order, or the snapshot when the journal no longer has them (check 25)', async () => {
    stack = await startCloudStack();
    const card = stack.host.journal.openAsks().find((e) => e.data.kind === 'approve-host');
    expect(card?.data.boot).toBe(stack.host.boot);
    const { mac } = await approveAsOwner(stack);
    await mac.catchUp();
    // The approval resolved the host's own card, by this Mac.
    expect(mac.state.cards.find((c) => c.card === card!.data.card)?.resolvedBy).toBe(mac.device.publicKey);
    const cursor = mac.state.cursor!.seq;
    mac.close();
    // While the client is away the host appends 40 entries: log merges, audit, a card.
    const phone = 'p'.repeat(43);
    const host = stack.host;
    const revoke = mac.sign('revoke-secret', { secret: 'K', version: 1 });
    host.mergeEntries([revoke], 'client');
    host.journal.append('ask', { card: 'consent:test', kind: 'consent', boot: host.boot });
    host.journal.append('ask-resolved', { card: 'consent:test', by: phone });
    while (host.journal.head < cursor + 40) host.audit('test-event', { n: host.journal.head });
    expect(host.journal.head).toBe(cursor + 40);
    const seen = recordSeqs(mac);
    await resumeSession(mac);
    // Exactly the 40 missing, in order and none twice, then what this session added; nothing before the cursor.
    expect(seen.seqs.slice(0, 40)).toEqual(range(cursor + 1, cursor + 40));
    expect(seen.seqs).toEqual(range(cursor + 1, seen.seqs[seen.seqs.length - 1]!));
    expect(mac.state.log.some((e) => e.id === revoke.id)).toBe(true);
    expect(mac.state.cards.find((c) => c.card === 'consent:test')?.resolvedBy).toBe(phone);
    expect(mac.state.audit.map((e) => e.hash)).toEqual(host.store.audit().map((e) => e.hash));
    expect(mac.state.auditBreak).toBeNull();

    // The journal is cut past the cursor: snapshot-required, then the snapshot, and the same end state.
    mac.close();
    for (let i = 0; i < 5; i++) host.audit('while-away', { i });
    host.journal.truncateBefore(host.journal.head + 1);
    const snap = recordSeqs(mac);
    await resumeSession(mac);
    expect(snap.snapshots).toHaveLength(1);
    expect(snap.seqs).toEqual([]);
    expect(mac.state.cursor?.seq).toBe(snap.snapshots[0]);
    expect(mac.state.log.map((e) => e.id).sort()).toEqual(host.logEntries.map((e) => e.id).sort());
    expect(mac.state.audit.map((e) => e.hash)).toEqual(host.store.audit().map((e) => e.hash).slice(0, mac.state.audit.length));
    expect(mac.state.audit.length).toBeGreaterThanOrEqual(host.store.audit().length - 3);
    expect(mac.state.auditBreak).toBeNull();
    // The host records each client's acknowledged seq (for "last synced" only).
    expect(host.journal.acked()[mac.device.publicKey]?.seq).toBe(mac.state.cursor?.seq);
  }, 20_000);

  it('closes the session on a dropped or swapped catch-up page, and the next resume continues from the last applied seq (check 26)', async () => {
    stack = await startCloudStack();
    await stack.startHost({ journalPageMs: 10 });
    await until(() => stack.host.relayMerged, 5000, 'merged');
    mitm = new MitmRelay(stack.relayUrl);
    await mitm.start();
    const { mac } = await approveAsOwner(stack, [], mitm.url);
    await mac.catchUp();
    const host = stack.host;
    const isPage = (msg: Record<string, unknown>, text: string) => msg.type === 'cloud_frame' && text.length > 50_000;

    // Three pages of entries. The relay drops the second.
    for (let i = 0; i < 1200; i++) host.audit('bulk', { i, pad: 'x'.repeat(80) });
    let pages = 0;
    mitm.rules = [({ dir, msg, text }) => (dir === 'down' && isPage(msg, text) && ++pages === 2 ? 'drop' : undefined)];
    const start = mac.state.cursor!.seq;
    await expect(mac.resume()).rejects.toThrow();
    expect(mac.state.cursor!.seq).toBe(start + 500);
    expect(mac.role).toBeNull();
    mitm.rules = [];
    const after = recordSeqs(mac);
    await resumeSession(mac);
    expect(after.seqs[0]).toBe(start + 501);
    expect(after.seqs).toEqual(range(start + 501, mac.state.cursor!.seq));
    expect(mac.state.audit.map((e) => e.hash)).toEqual(host.store.audit().map((e) => e.hash));

    // The relay swaps the first two pages: nothing from either is applied.
    for (let i = 0; i < 1200; i++) host.audit('bulk-2', { i, pad: 'y'.repeat(80) });
    let held: string | null = null;
    mitm.rules = [({ conn, dir, msg, text }) => {
      if (dir !== 'down' || !isPage(msg, text)) return;
      if (held === null) {
        held = text;
        return 'drop';
      }
      if (held !== 'sent') {
        const first = held;
        held = 'sent';
        setTimeout(() => conn.send('down', first), 5);
      }
    }];
    mac.close();
    const swappedFrom = mac.state.cursor!.seq;
    await expect(resumeSession(mac)).rejects.toThrow();
    expect(mac.state.cursor!.seq).toBe(swappedFrom);
    // Let the relay finish re-inserting the held page (into the dead session) before the next one opens.
    await new Promise((r) => setTimeout(r, 100));
    mitm.rules = [];
    const resumed = recordSeqs(mac);
    await resumeSession(mac);
    expect(resumed.seqs[0]).toBe(swappedFrom + 1);
    expect(mac.state.audit.map((e) => e.hash)).toEqual(host.store.audit().map((e) => e.hash));
  }, 30_000);

  it('queues a change until online and applies it once; never sends an approval past its expiry or across a host restart (check 27)', async () => {
    stack = await startCloudStack();
    mitm = new MitmRelay(stack.relayUrl);
    await mitm.start();
    let blocked = false;
    let dropReplies = 0;
    mitm.rules = [({ dir, msg }) => {
      if (msg.type !== 'cloud_frame') return;
      if (dir === 'up' && blocked) return 'drop';
      if (dir === 'down' && dropReplies > 0) {
        dropReplies--;
        return 'drop';
      }
    }];
    let skew = 0;
    const store = new MemoryClientStore();
    const open = () => stack.client({ store, mode: 'owner', ownerSecret: stack.ownerSecret, execKey: stack.execKey(), via: mitm!.url, now: () => Date.now() + skew });
    let mac = open();
    await mac.connect();
    await mac.openSession();
    expect((await approveCloudHost(mac, { ownerSecret: stack.ownerSecret, items: [], onCommitted: () => {} })).ok).toBe(true);

    // 1st transmission: the relay is blocked.
    blocked = true;
    const queued = await pushSecrets(mac, [item('A')], { timeoutMs: 500 });
    expect(queued.queued).toBeTruthy();
    const sendId = queued.queued!;
    expect(outboxStatus(mac.state, sendId, Date.now())).toBe('sending');
    expect(OUTBOX_TEXT[outboxStatus(mac.state, sendId, Date.now() + 6000)]).toBe('Queued until online');
    blocked = false;
    // 2nd: the host applies it, and its answer is lost.
    mac.close();
    await mac.connect();
    await mac.openSession();
    dropReplies = 1;
    await sendQueued(mac, 500);
    expect(outboxStatus(mac.state, sendId, Date.now() + 6000)).toBe('queued');
    // 3rd, on the next resume: the host answers with the first result.
    mac.close();
    await resumeSession(mac);
    expect(outboxStatus(mac.state, sendId, Date.now())).toBe('sent');
    expect(mac.state.opsDone.find((d) => d.sendId === sendId)?.attempts).toBe(3);
    expect(auditOf(stack, 'A').filter((e) => e.event === 'secret-pushed')).toHaveLength(1);
    expect(stack.host.store.vault().items.map((i) => i.id)).toEqual(['A']);

    // An approval that waits past its 10 minutes is dropped at the next start, never sent.
    blocked = true;
    const late = await pushSecrets(mac, [item('B')], { approval: true, timeoutMs: 500 });
    blocked = false;
    mac.close();
    skew = 11 * 60 * 1000;
    mac = open();
    expect(outboxStatus(mac.state, late.queued!, mac.now())).toBe('dropped');
    expect(mac.state.opsDone.find((d) => d.sendId === late.queued)?.note).toMatch(/^Your approval from \d\d:\d\d didn’t reach your cloud host\. Answer again\.$/);
    await resumeSession(mac);
    skew = 0;

    // An approval made for one boot is dropped when the client next meets another boot.
    blocked = true;
    const stale = await pushSecrets(mac, [item('C')], { approval: true, timeoutMs: 500 });
    blocked = false;
    mac.close();
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'restarted');
    await resumeSession(mac);
    expect(outboxStatus(mac.state, stale.queued!, mac.now())).toBe('dropped');
    for (const id of ['B', 'C']) expect(auditOf(stack, id)).toEqual([]);
    expect(stack.host.store.vault().items.map((i) => i.id)).toEqual(['A']);
  }, 30_000);

  it('keeps revoke-connector in force and passes a later release’s kind through host and client with equal hashes (check 28, host half)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const cut = mac.sign('revoke-connector', { grant: 'claude-ai-7' });
    const future = mac.sign('pause-assistants', { until: 9 });
    await mac.flushOutbox();
    await mac.sync();
    const host = stack.host;
    expect(host.state.revokedConnectors).toEqual(['claude-ai-7']);
    expect(host.logEntries.some((e) => e.id === future.id)).toBe(true);
    expect(ledgerApplied(host.ledger).has(cut.id)).toBe(true);
    expect(ledgerApplied(host.ledger).has(future.id)).toBe(false);
    // The effective hashes agree, so the client still attests a restarted host.
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'restarted');
    mac.close();
    await resumeSession(mac);
    expect(stack.host.hold).toBe(false);
    expect(mac.effectiveHash()).toBe(effectiveLogHash(stack.host.logEntries, stack.host.state));
    expect(mac.state.log.some((e) => e.id === future.id)).toBe(true);
  });

  it('exposes hold to local services: 503 with Retry-After until a device attests, and for good once locked (R4)', async () => {
    stack = await startCloudStack();
    expect(stack.host.isHeld()).toBe(true);
    expect(stack.host.holdResponse()).toMatchObject({ status: 503, headers: { 'Retry-After': '30' } });
    const { mac } = await approveAsOwner(stack);
    expect(stack.host.isHeld()).toBe(false);
    expect(stack.host.holdResponse()).toBeNull();
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'restarted');
    expect(stack.host.isHeld()).toBe(true);
    mac.close();
    await resumeSession(mac);
    expect(stack.host.isHeld()).toBe(false);
    stack.host.lockNow();
    expect(stack.host.isHeld()).toBe(true);
    expect(stack.host.holdResponse()?.body).toBe('Your cloud host is locked.');
  });
});
