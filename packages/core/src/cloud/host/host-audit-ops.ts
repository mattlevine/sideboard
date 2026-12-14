import type { AppMessage } from '../channel.js';
import { auditBreakIndex } from '../audit-log.js';
import { verifyAuditContinue } from '../approvals.js';
import type { CloudHost, HostSessionRow } from './cloud-host.js';
import { pageItems } from './host-journal.js';

/**
 * Audit continuation, step 4 of the reconnect order and independent of the
 * journal (docs/system/self-hosted-cloud.md §19.1 R1).
 *
 * `audit { from, head }`: the host compares the client's newest entry (`head`)
 * with its hash spine and answers with exactly one of:
 * - `audit-page { entries, more }`: the spine has `head` and the bodies after
 *   `from` are retained;
 * - `audit-gap { fromSeq, toSeq, resumeFrom }`: the spine matches, but bodies
 *   after it were rotated away (verified history whose bodies are gone);
 * - `audit-chain-break { reason: "shorter" }`: the host's chain ends before
 *   the client's head (a restore);
 * - `audit-chain-break { reason: "diverged", at }`: the same `seq` has another hash.
 * Every break carries the host's head as of this answer.
 *
 * `audit-continue { ack }`: the person chose "Continue anyway" on a device
 * after a break. The host accepts the signed acknowledgement when its
 * `hostHead` is on the current chain, appends it as an audit entry, and
 * answers `audit-checkpoint` with that entry: the root of the device's new copy.
 */

type Head = { seq: number; hash: string };

function parseHead(raw: unknown): Head | null {
  if (!raw || typeof raw !== 'object') return null;
  const h = raw as Record<string, unknown>;
  return typeof h.seq === 'number' && Number.isSafeInteger(h.seq) && h.seq >= 0 && typeof h.hash === 'string' ? { seq: h.seq, hash: h.hash } : null;
}

export function handleAuditOp(host: CloudHost, channel: string, row: HostSessionRow, message: AppMessage): void {
  if (message.type === 'audit-continue') return auditContinue(host, channel, row, message);
  const spine = host.store.auditSpine();
  const hostHead = spine[spine.length - 1] ?? null;
  const head = parseHead(message.head);
  const from = parseHead(message.from) ?? head;
  for (const point of [head, from]) {
    if (!point || point.seq === 0) continue;
    if (!hostHead || point.seq > hostHead.seq) {
      host.reply(channel, { type: 'audit-chain-break', reason: 'shorter', clientHead: point, hostHead });
      return;
    }
    const mine = spine[point.seq - 1]!;
    if (mine.hash !== point.hash) {
      host.reply(channel, { type: 'audit-chain-break', reason: 'diverged', at: { seq: point.seq, hostHash: mine.hash, clientHash: point.hash }, clientHead: point, hostHead });
      return;
    }
  }
  // The verifier (check 12): a retained body the client already holds that no longer hashes to its
  // spine entry is history rewritten on this volume. The client's copy keeps the original.
  // It starts after this device's own latest checkpoint: history it chose to continue past is not raised again.
  const all = host.store.audit();
  const upTo = head?.seq ?? 0;
  let checkpoint = 0;
  for (const e of all) if (e.event === 'audit-continue' && e.data.client === row.client) checkpoint = e.seq;
  for (const e of all) {
    if (e.seq > upTo) break;
    if (e.seq <= checkpoint) continue;
    const spined = spine[e.seq - 1];
    if (spined && (auditBreakIndex([e], { seq: e.seq - 1, hash: e.prev }) !== -1 || e.hash !== spined.hash)) {
      host.reply(channel, { type: 'audit-chain-break', reason: 'diverged', at: { seq: e.seq, hostHash: 'body-does-not-hash', clientHash: spined.hash }, clientHead: head, hostHead });
      return;
    }
  }
  const start = from?.seq ?? 0;
  const bodies = all.filter((e) => e.seq > start);
  const firstHeld = bodies[0]?.seq ?? (hostHead ? hostHead.seq + 1 : start + 1);
  if (firstHeld > start + 1) {
    const toSeq = firstHeld - 1;
    host.reply(channel, { type: 'audit-gap', fromSeq: start + 1, toSeq, resumeFrom: spine[toSeq - 1] });
    return;
  }
  const page = pageItems(bodies)[0] ?? [];
  const last = page[page.length - 1];
  host.reply(channel, { type: 'audit-page', entries: page, more: Boolean(last && hostHead && last.seq < hostHead.seq) });
}

function auditContinue(host: CloudHost, channel: string, row: HostSessionRow, message: AppMessage): void {
  const refuse = (reason: string) => host.reply(channel, { type: 'error', op: 'audit-continue', message: reason });
  const checked = verifyAuditContinue(row.client!, message.ack);
  if (!checked.ok) return refuse(`acknowledgement ${checked.reason}`);
  const ack = checked.body;
  if (ack.host !== host.identity.publicKey || ack.boot !== host.boot) return refuse('acknowledgement is for another host or boot');
  // The acknowledged head must be on this host's current chain, even if the head has moved on since.
  const spine = host.store.auditSpine();
  if (spine[ack.hostHead.seq - 1]?.hash !== ack.hostHead.hash) return refuse('that host head is not on the current chain');
  host.audit('audit-continue', {
    client: row.client,
    reason: ack.reason,
    clientHead: `${ack.clientHead.seq}:${ack.clientHead.hash}`,
    hostHead: `${ack.hostHead.seq}:${ack.hostHead.hash}`,
    sig: String((message.ack as { sig?: unknown }).sig ?? ''),
  });
  const checkpoint = host.auditHead!;
  host.reply(channel, { type: 'audit-checkpoint', checkpoint });
}
