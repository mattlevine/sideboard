import type { AppMessage } from '../channel.js';
import { auditBreakIndex, type AuditEntry } from '../audit-log.js';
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
 * - `audit-chain-break { reason: "diverged", at }`: the same `seq` has another hash;
 * - `audit-corrupt { seqs }`: the host's own check found retained bodies that
 *   no longer hash or link (an entry edited on this volume).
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
  // Host-side corruption (check 12): a retained body that no longer hashes or links. Answered on every
  // audit request until it is repaired, or this device's person continued past it (their latest checkpoint).
  // The corrupt set comes first: a checkpoint is taken only from an audit-continue entry that is not
  // itself in it, so an edited body made to look like this device's checkpoint hides nothing.
  const all = host.store.audit();
  const corrupt = corruptAuditSeqs(all, spine);
  const bad = new Set(corrupt);
  let checkpoint = 0;
  for (const e of all) if (e.event === 'audit-continue' && e.data.client === row.client && !bad.has(e.seq)) checkpoint = e.seq;
  const seqs = corrupt.filter((seq) => seq > checkpoint);
  if (seqs.length > 0) {
    host.reply(channel, { type: 'audit-corrupt', seqs, clientHead: head, hostHead });
    return;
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
  // Idempotent: the same signed acknowledgement (a retry after a lost reply, even across a restart)
  // gets the checkpoint it already committed, and nothing is appended.
  const sig = String((message.ack as { sig?: unknown }).sig ?? '');
  const all = host.store.audit();
  const bad = new Set(corruptAuditSeqs(all, host.store.auditSpine()));
  const earlier = all.find((e) => e.event === 'audit-continue' && e.data.client === row.client && e.data.sig === sig && !bad.has(e.seq));
  if (earlier) {
    host.reply(channel, { type: 'audit-checkpoint', checkpoint: { seq: earlier.seq, hash: earlier.hash } });
    return;
  }
  if (ack.host !== host.identity.publicKey || ack.boot !== host.boot) return refuse('acknowledgement is for another host or boot');
  // The acknowledged head must be on this host's current chain, even if the head has moved on since.
  const spine = host.store.auditSpine();
  if (spine[ack.hostHead.seq - 1]?.hash !== ack.hostHead.hash) return refuse('that host head is not on the current chain');
  host.audit('audit-continue', {
    client: row.client,
    reason: ack.reason,
    clientHead: `${ack.clientHead.seq}:${ack.clientHead.hash}`,
    hostHead: `${ack.hostHead.seq}:${ack.hostHead.hash}`,
    sig,
  });
  const checkpoint = host.auditHead!;
  host.reply(channel, { type: 'audit-checkpoint', checkpoint });
}

/**
 * The host's own chain check over its retained bodies (§19.1 R1: at boot,
 * before leaving `booting`, and before every `audit` answer): each body
 * hashes to its entry, links to the one before, and matches the spine.
 * Returns every affected `seq`.
 */
export function corruptAuditSeqs(all: ReadonlyArray<AuditEntry>, spine: ReadonlyArray<Head>): number[] {
  if (all.length === 0) return [];
  // After rotation the retained bodies start past genesis: anchor the check at the spine entry
  // just before the first retained body (auditBreakIndex otherwise starts from genesis and would
  // call a valid rotated suffix corrupt).
  const first = all[0]!;
  const checkpoint = first.seq > 1 ? (spine[first.seq - 2] ?? null) : null;
  if (first.seq > 1 && !checkpoint) return [first.seq];
  if (auditBreakIndex(all, checkpoint) === -1 && all.every((e) => spine[e.seq - 1]?.hash === e.hash)) return [];
  // Something is wrong: name every affected entry, each checked against its spine predecessor.
  const bad: number[] = [];
  let anchor = checkpoint;
  for (const e of all) {
    const spined = spine[e.seq - 1];
    if (auditBreakIndex([e], anchor) !== -1 || !spined || spined.hash !== e.hash) bad.push(e.seq);
    anchor = spined ?? { seq: e.seq, hash: e.hash };
  }
  return bad;
}

/** At boot, before leaving `booting` (§19.1 R1): the host's own check, its finding recorded in its own log. */
export function checkAuditAtBoot(host: CloudHost): void {
  // What the store repaired after a crash (a torn line, a spine row) is on the record first.
  if (host.store.auditRepairs.length > 0) host.audit('audit-crash-repaired', { repairs: [...host.store.auditRepairs] });
  const corrupt = corruptAuditSeqs(host.store.audit(), host.store.auditSpine());
  if (corrupt.length > 0) host.audit('audit-corrupt-found', { seqs: corrupt.map(String) });
}
