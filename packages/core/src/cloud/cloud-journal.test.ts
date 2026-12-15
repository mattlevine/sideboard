import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { answerCard, lockCloud, pushSecrets, resumeSession } from './client/client-flows.js';
import { continueAfterAuditBreak } from './client/audit-pull.js';
import { AUDIT_BREAK_TEXT } from './client/client-state.js';
import { RestrictedError } from './client/client-outbox.js';
import type { CloudClient } from './client/cloud-client.js';
import { raiseCard, resolveCard } from './host/host-journal-ops.js';
import { corruptAuditSeqs } from './host/host-audit-ops.js';
import { auditBreakIndex } from './audit-log.js';
import { PAGE_BYTES } from './host/host-journal.js';
import { consentCard } from './testing/cards.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { MitmRelay } from './testing/mitm-relay.js';

/**
 * §19.1 R1 (#598): the journal by `(gen, seq, hash)`, a consistent snapshot,
 * and the reconnect order with audit continuation on its own chain. The
 * production client against a real host and relay; a MITM where the check
 * needs the relay to misbehave.
 */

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
const head = (stack: CloudStack) => stack.host.journal.head!.seq;

describe('journal and reconnect order (§19.1 R1)', () => {
  let stack: CloudStack;
  let mitm: MitmRelay | null = null;
  afterEach(async () => {
    await mitm?.close();
    mitm = null;
    await stack?.close();
  });

  it('resumes by (gen, seq, hash): the 40 missing entries once and in order; a rolled-back host never serves a stale cursor (check 25)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    // The first sync takes the snapshot; the approval card it saw is resolved by this Mac.
    expect((await mac.catchUp()).path).toBe('snapshot');
    const cursor = mac.state.cursor!.seq;
    mac.close();
    const host = stack.host;
    raiseCard(host, consentCard('c1'));
    resolveCard(host, 'c1', 'phone-key');
    while (head(stack) < cursor + 40) host.audit('test-event', { n: head(stack) });
    const seen = recordSeqs(mac);
    await resumeSession(mac);
    expect(seen.seqs.slice(0, 40)).toEqual(range(cursor + 1, cursor + 40));
    expect(seen.seqs).toEqual(range(cursor + 1, mac.state.cursor!.seq));
    expect(mac.state.cards.find((c) => c.askId === 'c1')?.resolvedBy).toBe('phone-key');

    // Roll the host back, then let it write different entries past the client's cursor.
    const snap = stack.snapshot();
    for (let i = 0; i < 20; i++) host.audit('before-restore', { i });
    await mac.catchUp();
    const stale = mac.state.cursor!;
    mac.close();
    stack.restore(snap);
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'restored host merged');
    while (head(stack) < stale.seq + 5) stack.host.audit('after-restore', { n: head(stack) });
    const after = recordSeqs(mac);
    await mac.openSession();
    await mac.attest();
    const result = await mac.catchUp();
    expect(result).toMatchObject({ path: 'snapshot', snapshotReason: 'hash-mismatch' });
    expect(after.seqs).toEqual([]);
    expect(mac.state.cursor?.gen).toBe(stale.gen);
    expect(mac.state.cursor?.seq).toBeGreaterThanOrEqual(stale.seq);
  }, 20_000);

  it('resumes from exactly one entry before the oldest retained only with its prevHash; two back is below retention (check 25)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    await mac.catchUp();
    const host = stack.host;
    const at = mac.state.cursor!;
    for (let i = 0; i < 10; i++) host.audit('retained', { i });
    host.journal.dropBefore(at.seq + 1);
    const seen = recordSeqs(mac);
    expect((await mac.catchUp()).path).toBe('pages');
    expect(seen.seqs[0]).toBe(at.seq + 1);
    // A wrong hash at that position is a mismatch.
    const next = mac.state.cursor!;
    for (let i = 0; i < 5; i++) host.audit('more', { i });
    host.journal.dropBefore(next.seq + 1);
    mac.state.cursor = { ...next, hash: 'x'.repeat(43) };
    expect(await mac.catchUp()).toMatchObject({ path: 'snapshot', snapshotReason: 'hash-mismatch' });
    // Two entries back is below retention.
    const now = mac.state.cursor!;
    for (let i = 0; i < 5; i++) host.audit('again', { i });
    host.journal.dropBefore(now.seq + 2);
    expect(await mac.catchUp()).toMatchObject({ path: 'snapshot', snapshotReason: 'below-retention' });
  });

  it('takes a snapshot with one boundary on every page while entries keep coming, then resumes with nothing missing or twice (check 26)', async () => {
    stack = await startCloudStack();
    await stack.startHost({ journalPageMs: 60 });
    await until(() => stack.host.relayMerged, 5000, 'merged');
    const { mac } = await approveAsOwner(stack);
    const host = stack.host;
    for (let i = 0; i < 1200; i++) raiseCard(host, consentCard(`bulk-${i}`));
    // 50 entries a second while the snapshot pages go out.
    let n = 0;
    const writer = setInterval(() => {
      const id = `live-${n++}`;
      raiseCard(host, consentCard(id));
      if (n % 3 === 0) resolveCard(host, `bulk-${n}`, 'phone-key');
    }, 20);
    const frames: Record<string, unknown>[] = [];
    let hook: ((m: Record<string, unknown> & { type: string }) => void) | null = null;
    Object.defineProperty(mac, 'journalPage', {
      get: () => hook,
      set: (fn) => {
        hook = fn ? (m) => (frames.push(m), fn(m)) : null;
      },
      configurable: true,
    });
    const auditTip = mac.state.auditTip;
    expect((await mac.catchUp()).path).toBe('snapshot');
    clearInterval(writer);
    const pages = frames.filter((f) => f.type === 'snapshot-page');
    expect(pages.length).toBeGreaterThanOrEqual(3);
    expect(new Set(pages.map((p) => JSON.stringify(p.boundary))).size).toBe(1);
    for (const p of pages) expect(JSON.stringify(p.openAsks).length).toBeLessThanOrEqual(PAGE_BYTES + 64 * 1024);
    // A snapshot never moves the audit position.
    expect(mac.state.auditTip).toEqual(auditTip);
    const boundary = pages[0]!.boundary as { seq: number };
    const seen = recordSeqs(mac);
    expect((await mac.catchUp()).path).toBe('pages');
    expect(seen.seqs[0]).toBe(boundary.seq + 1);
    expect(new Set(seen.seqs).size).toBe(seen.seqs.length);
    const hostOpen = host.journal.openAsks().map((e) => e.body.askId).sort();
    const mine = mac.state.cards.filter((c) => !c.resolvedBy).map((c) => c.askId).sort();
    expect(mine).toEqual(hostOpen);
    expect(new Set(mac.state.cards.map((c) => c.askId)).size).toBe(mac.state.cards.length);
  }, 30_000);

  it('runs handshake, sync, attest and audit in hold, and answers resume and the outbox with held (check 27)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'restarted');
    mac.close();
    await mac.openSession();
    expect(stack.host.hostState).toBe('hold');
    await mac.sync();
    expect((await mac.continueAudit()).ok).toBe(true);
    expect(await mac.catchUp()).toEqual({ path: 'held' });
    expect(await pushSecrets(mac, [{ id: 'H', project: '', name: 'H', kind: 'env', version: 1, value: canary(), cloudOnly: true }], { timeoutMs: 2000 })).toMatchObject({ reason: 'held' });
    expect(await mac.attest()).toBe(true);
    expect(stack.host.hostState).toBe('serving');
  });

  it('anchors the host’s audit check at the spine checkpoint after rotation: a valid rotated suffix is clean, corruption inside it is caught (check 27)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    for (let i = 0; i < 20; i++) stack.host.audit('before-rotation', { i });
    await mac.continueAudit();
    const cut = stack.host.auditHead!.seq - 9;
    stack.host.store.rotateAudit(cut);
    const kept = stack.host.store.audit();
    expect(kept[0]!.seq).toBe(cut);
    // From genesis, the valid suffix would look broken; anchored at the spine it is clean.
    expect(auditBreakIndex(kept)).toBe(0);
    expect(corruptAuditSeqs(kept, stack.host.store.auditSpine())).toEqual([]);
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'restarted');
    expect(stack.host.store.audit().some((e) => e.event === 'audit-corrupt-found')).toBe(false);
    mac.close();
    await resumeSession(mac);
    expect(mac.state.auditBreak).toBeNull();
    // A body inside the rotated suffix changes on disk, and so does the first retained one.
    const file = join(stack.dataDir, 'audit.jsonl');
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    const alter = (i: number) => {
      const e = JSON.parse(lines[i]!) as { seq: number; data: Record<string, unknown> };
      e.data = { ...e.data, altered: true };
      lines[i] = JSON.stringify(e);
      return e.seq;
    };
    const firstSeq = alter(0);
    const midSeq = alter(4);
    writeFileSync(file, `${lines.join('\n')}\n`);
    expect(corruptAuditSeqs(stack.host.store.audit(), stack.host.store.auditSpine())).toEqual([firstSeq, midSeq]);
    const res = await mac.continueAudit();
    expect(res.brk).toMatchObject({ reason: 'corrupt', seqs: [firstSeq, midSeq] });
  });

  it('records a retention gap, and a shorter chain without touching the copy; Continue anyway checkpoints so it never repeats (check 27)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    await mac.continueAudit();
    const host = stack.host;
    const tip = mac.state.auditTip!;
    for (let i = 0; i < 10; i++) host.audit('rotated', { i });
    host.store.rotateAudit(tip.seq + 6);
    const gap = await mac.continueAudit();
    expect(gap).toMatchObject({ ok: true, gaps: 1 });
    expect(mac.state.auditGaps).toEqual([{ fromSeq: tip.seq + 1, toSeq: tip.seq + 5 }]);
    expect(mac.state.auditTip?.seq).toBe(host.auditHead!.seq);

    // A restore to an earlier point: the host's chain ends before this copy's head.
    const snap = stack.snapshot();
    for (let i = 0; i < 200; i++) host.audit('lost-by-restore', { i });
    await mac.continueAudit();
    const copy = structuredClone(mac.state.audit);
    mac.close();
    stack.restore(snap);
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'restored');
    const welcome = await mac.openSession();
    await mac.sync();
    await mac.attest();
    const brk = await mac.continueAudit();
    expect(brk.brk).toMatchObject({ reason: 'shorter' });
    // The break carries the host's head as of the answer, newer than welcome's (attested came after).
    expect(brk.brk!.hostHead!.seq).toBeGreaterThan((welcome.auditHead as { seq: number }).seq);
    expect(mac.state.audit).toEqual(copy);
    expect(mac.state.localAudit.some((r) => r.event === 'audit-break' && r.data.warning === AUDIT_BREAK_TEXT)).toBe(true);
    // Restricted: no push, no approval; Lock still works (below, on a diverged break).
    await expect(pushSecrets(mac, [])).rejects.toBeInstanceOf(RestrictedError);
    raiseCard(stack.host, consentCard('while-broken'));
    await expect(answerCard(mac, 'while-broken', 'allow')).rejects.toBeInstanceOf(RestrictedError);

    const checkpoint = await continueAfterAuditBreak(mac);
    expect(mac.state.auditEvidence).toHaveLength(1);
    expect(mac.state.auditEvidence[0]!.copy).toEqual(copy);
    expect(checkpoint.seq).toBe(stack.host.auditHead!.seq);
    mac.close();
    await resumeSession(mac);
    expect(mac.state.auditBreak).toBeNull();
    expect(mac.state.auditRoot).toEqual(checkpoint);
    expect(mac.state.auditTip?.seq).toBe(stack.host.auditHead!.seq);
  }, 20_000);

  it('reports a diverged chain even when rotation dropped the rewritten entry, catches an altered body, and Lock still works (check 27)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    await mac.continueAudit();
    const host = stack.host;
    // A body altered on disk past this copy's head (its stored hash unchanged): the client re-hashes it.
    for (let i = 0; i < 3; i++) host.audit('ahead', { i });
    const file = join(stack.dataDir, 'audit.jsonl');
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    const target = JSON.parse(lines[lines.length - 2]!) as { seq: number; data: Record<string, unknown> };
    target.data = { ...target.data, altered: true };
    lines[lines.length - 2] = JSON.stringify(target);
    writeFileSync(file, `${lines.join('\n')}\n`);
    const corrupt = await mac.continueAudit();
    expect(corrupt.brk).toMatchObject({ reason: 'corrupt', at: target.seq });
    await expect(pushSecrets(mac, [])).rejects.toBeInstanceOf(RestrictedError);
    await continueAfterAuditBreak(mac);

    // History rewritten at the copy's head, then that body rotated away: still diverged, never a gap.
    for (let i = 0; i < 3; i++) host.audit('more', { i });
    await mac.continueAudit();
    const tip = mac.state.auditTip!;
    const spinePath = join(stack.dataDir, 'audit-spine.jsonl');
    const spine = readFileSync(spinePath, 'utf8').trim().split('\n');
    spine[tip.seq - 1] = `${tip.seq} ${'r'.repeat(43)}`;
    writeFileSync(spinePath, `${spine.join('\n')}\n`);
    host.store.rotateAudit(tip.seq + 1);
    const diverged = await mac.continueAudit();
    expect(diverged.brk).toMatchObject({ reason: 'diverged', at: tip.seq });
    // Restricted, but Lock works.
    const lock = await lockCloud(mac);
    expect(lock.relayDisconnect).toBe(true);
    expect(stack.host.locked).toBe(true);
  }, 20_000);

  it('catches a body altered on the host’s disk at the next boot and the next audit request, with both current heads (check 27)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    while (stack.host.auditHead!.seq < 60) stack.host.audit('filler', { n: stack.host.auditHead!.seq });
    expect((await mac.continueAudit()).ok).toBe(true);
    // Entry 50's body changes; its hash field and the spine do not.
    const file = join(stack.dataDir, 'audit.jsonl');
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    const i = lines.findIndex((l) => (JSON.parse(l) as { seq: number }).seq === 50);
    const edited = JSON.parse(lines[i]!) as { data: Record<string, unknown> };
    edited.data = { ...edited.data, altered: true };
    lines[i] = JSON.stringify(edited);
    writeFileSync(file, `${lines.join('\n')}\n`);
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'restarted');
    expect(stack.host.store.audit().find((e) => e.event === 'audit-corrupt-found')?.data.seqs).toEqual(['50']);
    mac.close();
    await mac.openSession();
    await mac.sync();
    await mac.attest();
    const res = await mac.continueAudit();
    expect(res.brk).toMatchObject({ reason: 'corrupt', seqs: [50], clientHead: mac.state.auditTip, hostHead: stack.host.auditHead });
    expect(mac.restricted).toBe(true);
    await expect(pushSecrets(mac, [])).rejects.toBeInstanceOf(RestrictedError);
  });

  it('returns the same checkpoint to a retried acknowledgement after its reply was lost, and keeps the evidence once (check 27)', async () => {
    stack = await startCloudStack();
    mitm = new MitmRelay(stack.relayUrl);
    await mitm.start();
    let dropNext = false;
    mitm.rules = [({ dir, msg }) => {
      if (dir === 'down' && msg.type === 'cloud_frame' && dropNext) {
        dropNext = false;
        return 'drop';
      }
    }];
    const { mac } = await approveAsOwner(stack, [], mitm.url);
    await mac.continueAudit();
    const snap = stack.snapshot();
    for (let i = 0; i < 100; i++) stack.host.audit('lost', { i });
    await mac.continueAudit();
    mac.close();
    stack.restore(snap);
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'restored');
    await resumeSession(mac);
    expect(mac.state.auditBreak?.reason).toBe('shorter');
    dropNext = true;
    await expect(continueAfterAuditBreak(mac, 800)).rejects.toThrow();
    const continues = () => stack.host.store.audit().filter((e) => e.event === 'audit-continue');
    expect(continues()).toHaveLength(1);
    mac.close();
    await resumeSession(mac);
    const checkpoint = await continueAfterAuditBreak(mac);
    expect(continues()).toHaveLength(1);
    expect(checkpoint).toEqual({ seq: continues()[0]!.seq, hash: continues()[0]!.hash });
    expect(mac.state.auditEvidence).toHaveLength(1);
    mac.close();
    await resumeSession(mac);
    expect(mac.state.auditBreak).toBeNull();
    expect(mac.state.auditRoot).toEqual(checkpoint);
    expect(mac.state.auditEvidence).toHaveLength(1);
  }, 20_000);

  it('closes the session on a dropped or swapped journal page; the next resume continues from the last committed cursor (check 27)', async () => {
    stack = await startCloudStack();
    await stack.startHost({ journalPageMs: 10 });
    await until(() => stack.host.relayMerged, 5000, 'merged');
    mitm = new MitmRelay(stack.relayUrl);
    await mitm.start();
    const { mac } = await approveAsOwner(stack, [], mitm.url);
    await mac.catchUp();
    const host = stack.host;
    const isPage = (msg: Record<string, unknown>, text: string) => msg.type === 'cloud_frame' && text.length > 50_000;
    for (let i = 0; i < 1200; i++) host.audit('bulk', { i, pad: 'x'.repeat(120) });
    let pages = 0;
    mitm.rules = [({ dir, msg, text }) => (dir === 'down' && isPage(msg, text) && ++pages === 2 ? 'drop' : undefined)];
    const start = mac.state.cursor!.seq;
    await expect(mac.catchUp()).rejects.toThrow();
    const committed = mac.state.cursor!.seq;
    expect(committed).toBeGreaterThan(start);
    mitm.rules = [];
    const after = recordSeqs(mac);
    await resumeSession(mac);
    expect(after.seqs[0]).toBe(committed + 1);
    expect(mac.state.cursor!.seq).toBe(head(stack));

    for (let i = 0; i < 1200; i++) host.audit('bulk-2', { i, pad: 'y'.repeat(120) });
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
    const swappedFrom = mac.state.cursor!.seq;
    await expect(mac.catchUp()).rejects.toThrow();
    expect(mac.state.cursor!.seq).toBe(swappedFrom);
    await new Promise((r) => setTimeout(r, 100));
    mitm.rules = [];
    const resumed = recordSeqs(mac);
    await resumeSession(mac);
    expect(resumed.seqs[0]).toBe(swappedFrom + 1);
    expect(mac.state.cursor!.seq).toBe(head(stack));
  }, 30_000);
});
