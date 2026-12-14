import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppMessage } from '../channel.js';
import { auditBreakIndex } from '../audit-log.js';
import type { CloudHost, HostSessionRow } from './cloud-host.js';

/**
 * Journal operations and send deduplication on the cloud host
 * (docs/system/self-hosted-cloud.md §18.2–§18.3, §19.1 R1–R2).
 *
 * - `resume { cursor }`: the first operation of every enrolled session. The
 *   host streams `journal-page` frames after the cursor (paced at 4 per
 *   second, so one device catching up cannot starve another), then
 *   `caught-up` with its audit head and its own chain check. A cursor from
 *   another host identity, or below the low-water mark, gets
 *   `snapshot-required`.
 * - `snapshot`: the log and the open cards, with the `seq` to continue from.
 * - `journal-ack { seq }`: the client applied up to `seq` (status only).
 * - Any operation with a `sendId` runs once: a retransmission gets the first
 *   reply again. An approval also carries the boot it was made for and its
 *   expiry; the host refuses it on another boot or after the expiry.
 */

export const JOURNAL_OPS = new Set(['resume', 'snapshot', 'journal-ack']);
export const APPROVAL_TTL_MS = 10 * 60 * 1000;

function auditState(host: CloudHost) {
  const all = host.store.audit();
  return { auditHead: host.auditHead, auditBreakAt: auditBreakIndex(all) };
}

export function handleJournalOp(host: CloudHost, channel: string, row: HostSessionRow, message: AppMessage): void {
  const journal = host.journal;
  if (message.type === 'journal-ack') {
    const seq = typeof message.seq === 'number' ? Math.min(message.seq, journal.head) : -1;
    if (seq >= 0) journal.ack(row.client!, seq);
    host.reply(channel, { type: 'journal-acked', seq });
    return;
  }
  if (message.type === 'snapshot') {
    host.reply(channel, {
      type: 'snapshot',
      host: host.identity.publicKey,
      seq: journal.head,
      log: host.logEntries,
      asks: journal.openAsks(),
      owner: host.state.owner,
      ...auditState(host),
    });
    return;
  }
  // resume
  const cursor = message.cursor as { host?: unknown; seq?: unknown } | null | undefined;
  const seq = cursor && cursor.host === host.identity.publicKey && typeof cursor.seq === 'number' ? cursor.seq : cursor ? -1 : 0;
  if (seq < 0 || !journal.covers(seq)) {
    host.reply(channel, { type: 'snapshot-required', low: journal.low, head: journal.head });
    return;
  }
  journal.ack(row.client!, seq);
  const session = row.session;
  let at = seq;
  const next = () => {
    if (session.closed || !host.sessions.has(channel)) return;
    // Retention may pass the cursor mid-stream: the client takes the snapshot instead.
    if (!journal.covers(at)) return host.reply(channel, { type: 'snapshot-required', low: journal.low, head: journal.head });
    const page = journal.page(at);
    if (page.entries.length === 0) {
      host.reply(channel, { type: 'caught-up', seq: at, ...auditState(host) });
      return;
    }
    host.reply(channel, { type: 'journal-page', from: at, to: page.to, entries: page.entries });
    at = page.to;
    setTimeout(next, host.journalPageMs).unref?.();
  };
  next();
}

/** Replies to operations that carried a `sendId`, kept on the volume so a retransmission after a restart still runs once. */
type Sends = Record<string, { time: number; reply: Record<string, unknown> }>;

export class SendLedger {
  private sends: Sends;
  private readonly path: string;

  constructor(
    dir: string,
    private readonly now: () => number,
    private readonly keep = 2000,
  ) {
    this.path = join(dir, 'sends.json');
    this.sends = existsSync(this.path) ? (JSON.parse(readFileSync(this.path, 'utf8')) as Sends) : {};
  }

  get(sendId: string): Record<string, unknown> | null {
    return this.sends[sendId]?.reply ?? null;
  }

  record(sendId: string, reply: Record<string, unknown>): void {
    this.sends[sendId] = { time: this.now(), reply };
    const ids = Object.keys(this.sends);
    if (ids.length > this.keep) {
      ids.sort((a, b) => this.sends[a]!.time - this.sends[b]!.time);
      for (const id of ids.slice(0, ids.length - this.keep)) delete this.sends[id];
    }
    writeFileSync(this.path, `${JSON.stringify(this.sends)}\n`, { mode: 0o600 });
  }
}

const SEND_ID = /^[A-Za-z0-9_-]{16,64}$/;

/**
 * What to do with an operation before it runs: `run` it (recording the reply
 * under its `sendId`), `answered` (a retransmission; the first reply was sent
 * again), or `refused` (an approval for another boot, or past its expiry).
 */
export function screenSend(host: CloudHost, channel: string, message: AppMessage): 'run' | 'answered' | 'refused' {
  const sendId = typeof message.sendId === 'string' && SEND_ID.test(message.sendId) ? message.sendId : null;
  if (!sendId) return 'run';
  const prior = host.sends.get(sendId);
  if (prior) {
    host.reply(channel, { ...prior, sendId, duplicate: true });
    return 'answered';
  }
  const approval = message.approval as { boot?: unknown; expiresAt?: unknown } | undefined;
  if (approval) {
    const reason =
      approval.boot !== host.boot ? 'approval was made for an earlier boot of this host' : typeof approval.expiresAt !== 'number' || host.now() > approval.expiresAt ? 'approval expired' : null;
    if (reason) {
      host.audit('op-refused', { op: message.type, reason });
      host.reply(channel, { type: 'error', op: message.type, sendId, message: reason });
      return 'refused';
    }
  }
  host.pendingSends.set(channel, sendId);
  return 'run';
}

/** The stack's own approval card for this boot (§19.1 R1: `ask` / `ask-resolved`). */
export function raiseApprovalCard(host: CloudHost): void {
  for (const ask of host.journal.openAsks()) {
    if (ask.data.kind === 'approve-host' && ask.data.boot !== host.boot) host.journal.append('ask-resolved', { card: ask.data.card, by: 'expired' });
  }
  if (host.binding !== 'bound' && !host.locked) host.journal.append('ask', { card: `approve-host:${host.boot}`, kind: 'approve-host', boot: host.boot });
}

export function resolveCards(host: CloudHost, by: string): void {
  for (const ask of host.journal.openAsks()) host.journal.append('ask-resolved', { card: ask.data.card, by });
}
