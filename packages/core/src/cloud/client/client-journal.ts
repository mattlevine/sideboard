import { mergeAuditCopy, type AuditEntry } from '../audit-log.js';
import type { AppMessage } from '../channel.js';
import type { CloudClientState, HostCard } from './client-state.js';
import { pullAuditPages } from './audit-pull.js';

/**
 * Catch-up from the cloud host's journal (docs/system/self-hosted-cloud.md
 * §18.2, §19.1 R1). `resume { cursor }` is the first operation of every
 * session the client library opens. The host streams pages after the cursor
 * inside the E2E channel, whose per-frame counters close the session on a
 * dropped or reordered page; the cursor advances only with each page applied,
 * so the next resume continues from the last applied `seq`.
 *
 * S1's entries: `log` ids (the session's `sync` fetches any this device
 * lacks), `audit` entries (merged into this device's copy, which is never
 * rewritten), the host's cards, and ownership changes. A cursor the host no
 * longer covers takes the snapshot path: the whole log, the open cards, and
 * the audit pages after this device's copy.
 */

type JournalEntry = { seq: number; time: number; kind: string; data: Record<string, unknown> };

export type JournalClient = {
  state: CloudClientState;
  hostKey: string | null;
  save(): void;
  note(event: string, data: Record<string, unknown>): void;
  mergeLog(raws: unknown[]): void;
  request(message: Record<string, unknown>, replyTypes: string[], timeoutMs?: number): Promise<AppMessage>;
  /** Pages arrive unsolicited between `resume` and `caught-up`. */
  journalPage: ((message: AppMessage) => void) | null;
  emit(event: { kind: 'journal'; seqs: number[]; head: number | null }): void;
};

export type CatchUpResult = { path: 'pages' | 'snapshot'; applied: number; seq: number; needsSync: boolean };

function auditBreak(client: JournalClient, at: number, reason: string): void {
  client.state.auditBreak = { at, reason };
  client.note('audit-break', { at, reason });
}

function applyEntry(client: JournalClient, e: JournalEntry): boolean {
  const state = client.state;
  switch (e.kind) {
    case 'log': {
      const have = new Set(state.log.map((l) => l.id));
      return Array.isArray(e.data.ids) && (e.data.ids as unknown[]).some((id) => typeof id === 'string' && !have.has(id));
    }
    case 'audit': {
      if (state.auditBreak) return false;
      const merged = mergeAuditCopy(state.audit, [e.data.entry as AuditEntry]);
      state.audit = merged.copy;
      if (!merged.ok) auditBreak(client, merged.breakAt, merged.reason);
      return false;
    }
    case 'ask': {
      const card: HostCard = { card: String(e.data.card), kind: String(e.data.kind ?? ''), boot: typeof e.data.boot === 'string' ? e.data.boot : null, seq: e.seq, resolvedBy: null };
      state.cards = [...state.cards.filter((c) => c.card !== card.card), card];
      return false;
    }
    case 'ask-resolved':
      state.cards = state.cards.map((c) => (c.card === e.data.card ? { ...c, resolvedBy: String(e.data.by ?? 'unknown') } : c));
      return false;
    default:
      // `owner`, and kinds from a later release: nothing to apply in S1.
      return false;
  }
}

/** The audit head check that used to end every audit pull, now at `caught-up`. */
function checkAuditHead(client: JournalClient, reply: AppMessage): void {
  if (client.state.auditBreak) return;
  const breakAt = typeof reply.auditBreakAt === 'number' ? reply.auditBreakAt : -1;
  if (breakAt >= 0) return auditBreak(client, breakAt + 1, 'the host’s audit log no longer chains (an entry was edited)');
  const head = reply.auditHead as { seq: number; hash: string } | null;
  const last = client.state.audit[client.state.audit.length - 1];
  if (head && (!last || last.seq !== head.seq || last.hash !== head.hash)) auditBreak(client, head.seq, 'the host’s audit log does not match its advertised head');
}

export async function catchUp(client: JournalClient, timeoutMs = 30_000): Promise<CatchUpResult> {
  const host = client.hostKey;
  if (!host) throw new Error('no cloud host key');
  const mine = client.state.cursor?.host === host ? client.state.cursor : null;
  let seq = mine?.seq ?? 0;
  let applied = 0;
  let needsSync = false;
  let pageError: string | null = null;
  client.journalPage = (msg) => {
    const entries = Array.isArray(msg.entries) ? (msg.entries as JournalEntry[]) : [];
    if (msg.from !== seq || entries.some((e, i) => e.seq !== seq + 1 + i)) {
      pageError ??= `journal page out of order (expected after ${seq}, got ${String(msg.from)})`;
      return;
    }
    for (const e of entries) needsSync = applyEntry(client, e) || needsSync;
    seq = entries.length ? entries[entries.length - 1]!.seq : seq;
    applied += entries.length;
    client.state.cursor = { host, seq };
    client.save();
    client.emit({ kind: 'journal', seqs: entries.map((e) => e.seq), head: null });
  };
  try {
    const reply = await client.request({ type: 'resume', cursor: mine }, ['caught-up', 'snapshot-required'], timeoutMs);
    if (pageError) throw new Error(pageError);
    if (reply.type === 'caught-up') {
      checkAuditHead(client, reply);
      client.save();
      await client.request({ type: 'journal-ack', seq }, ['journal-acked']);
      return { path: 'pages', applied, seq, needsSync };
    }
  } finally {
    client.journalPage = null;
  }
  // The host no longer holds entries after this cursor (or it is another host): take the snapshot.
  const snap = await client.request({ type: 'snapshot' }, ['snapshot'], timeoutMs);
  if (snap.host !== host) throw new Error('snapshot from another host');
  client.mergeLog(Array.isArray(snap.log) ? snap.log : []);
  const open = (Array.isArray(snap.asks) ? (snap.asks as JournalEntry[]) : []).map((e) => ({
    card: String(e.data.card),
    kind: String(e.data.kind ?? ''),
    boot: typeof e.data.boot === 'string' ? e.data.boot : null,
    seq: e.seq,
    resolvedBy: null,
  }));
  const openIds = new Set(open.map((c) => c.card));
  client.state.cards = [...client.state.cards.filter((c) => !openIds.has(c.card)).map((c) => (c.resolvedBy ? c : { ...c, resolvedBy: 'unknown' })), ...open];
  await pullAuditPages(client);
  const at = typeof snap.seq === 'number' ? snap.seq : 0;
  client.state.cursor = { host, seq: at };
  client.save();
  client.emit({ kind: 'journal', seqs: [], head: at });
  await client.request({ type: 'journal-ack', seq: at }, ['journal-acked']);
  return { path: 'snapshot', applied: 0, seq: at, needsSync: true };
}
