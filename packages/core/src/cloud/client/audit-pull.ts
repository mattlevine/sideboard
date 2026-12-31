import { auditBreakIndex, type AuditEntry } from '../audit-log.js';
import type { AppMessage } from '../channel.js';
import { signAuditContinue, type AuditContinueReason } from '../approvals.js';
import { AUDIT_BREAK_TEXT, type AuditBreak, type AuditPoint, type CloudClientState } from './client-state.js';

/**
 * Audit continuation (docs/system/self-hosted-cloud.md §19.1 R1), step 4 of
 * the reconnect order, on the audit chain's own `(seq, hash)` and never on
 * the journal. The client's copy is never rewritten:
 * - every received body is re-hashed and must link to the copy's tip;
 * - an `audit-gap` is recorded as verified history whose bodies are gone;
 * - an `audit-chain-break` (the host's chain is shorter, or diverged) or a
 *   body that does not hash is recorded with both heads, a red warning
 *   shows, and the device is restricted to log sync, attestation, Lock and
 *   read-only status until the person decides.
 * "Continue anyway" signs an acknowledgement; the host appends it and names
 * that entry as the checkpoint. The old copy moves aside as evidence, and a
 * new segment starts at the checkpoint, so the same break is not raised again.
 */

type AuditClient = {
  state: CloudClientState;
  hostKey: string | null;
  boot: string | null;
  device: { secretKey: string; publicKey: string };
  now(): number;
  save(): void;
  note(event: string, data: Record<string, unknown>): void;
  request(message: Record<string, unknown>, replyTypes: string[], timeoutMs?: number): Promise<AppMessage>;
};

export type AuditResult = { ok: boolean; added: number; gaps: number; brk?: AuditBreak };

function recordBreak(client: AuditClient, brk: Omit<AuditBreak, 'time'>): AuditResult {
  const full: AuditBreak = { ...brk, time: client.now() };
  client.state.auditBreak = full;
  client.note('audit-break', { ...full, warning: AUDIT_BREAK_TEXT });
  client.save();
  return { ok: false, added: 0, gaps: 0, brk: full };
}

/** The copy now comes from this session's host: a sync time recorded for another host does not carry over. */
function pulledFrom(client: AuditClient): void {
  if (!client.hostKey || client.state.auditHost === client.hostKey) return;
  client.state.auditHost = client.hostKey;
  delete client.state.auditSyncedAt;
}

export async function continueAudit(client: AuditClient, timeoutMs = 10_000): Promise<AuditResult> {
  if (client.state.auditBreak) return { ok: false, added: 0, gaps: 0, brk: client.state.auditBreak };
  let added = 0;
  let gaps = 0;
  for (let round = 0; round < 10_000; round++) {
    const tip = client.state.auditTip;
    const reply = await client.request({ type: 'audit', from: tip, head: tip }, ['audit-page', 'audit-gap', 'audit-chain-break', 'audit-corrupt'], timeoutMs);
    if (reply.type === 'audit-corrupt') {
      // The host's own check found retained bodies that no longer hash or link.
      const seqs = Array.isArray(reply.seqs) ? (reply.seqs as number[]) : [];
      const res = recordBreak(client, { reason: 'corrupt', at: seqs[0] ?? null, seqs, clientHead: (reply.clientHead as AuditPoint) ?? tip, hostHead: (reply.hostHead as AuditPoint) ?? null });
      return { ...res, added, gaps };
    }
    if (reply.type === 'audit-chain-break') {
      const at = reply.at as { seq: number } | undefined;
      const res = recordBreak(client, {
        reason: reply.reason === 'diverged' ? 'diverged' : 'shorter',
        at: at?.seq ?? null,
        clientHead: (reply.clientHead as AuditPoint) ?? tip,
        hostHead: (reply.hostHead as AuditPoint) ?? null,
      });
      return { ...res, added, gaps };
    }
    if (reply.type === 'audit-gap') {
      const resumeFrom = reply.resumeFrom as AuditPoint;
      client.state.auditGaps.push({ fromSeq: Number(reply.fromSeq), toSeq: Number(reply.toSeq) });
      client.state.auditTip = resumeFrom;
      pulledFrom(client);
      client.note('audit-gap', { fromSeq: reply.fromSeq, toSeq: reply.toSeq, text: `Audit history missing between ${String(reply.fromSeq)} and ${String(reply.toSeq)}` });
      client.save();
      gaps++;
      continue;
    }
    const entries = Array.isArray(reply.entries) ? (reply.entries as AuditEntry[]) : [];
    for (const e of entries) {
      const from = client.state.auditTip;
      // Bodies are always checked: the hash is recomputed and the link to this copy's tip verified.
      if (auditBreakIndex([e], from) !== -1) {
        const res = recordBreak(client, { reason: 'corrupt', at: e.seq, seqs: [e.seq], clientHead: from, hostHead: { seq: e.seq, hash: e.hash } });
        return { ...res, added, gaps };
      }
      client.state.audit.push(e);
      client.state.auditTip = { seq: e.seq, hash: e.hash };
      pulledFrom(client);
      added++;
    }
    const complete = reply.more !== true || entries.length === 0;
    if (complete) {
      pulledFrom(client);
      client.state.auditSyncedAt = client.now();
    }
    client.save();
    if (complete) return { ok: true, added, gaps };
  }
  return { ok: true, added, gaps };
}

/**
 * "Continue anyway" after a break: the person's decision on this device,
 * signed with its enrolled key. Returns the checkpoint the new copy segment starts at.
 */
export async function continueAfterAuditBreak(client: AuditClient, timeoutMs = 10_000): Promise<AuditPoint> {
  const brk = client.state.auditBreak;
  if (!brk) throw new Error('there is no audit break to continue past');
  if (!client.hostKey || !client.boot || !brk.hostHead) throw new Error('open a session first');
  const clientHead = brk.clientHead ?? client.state.auditTip ?? brk.hostHead;
  // Signed once and kept: a retry after a lost reply sends the same signature, and the host returns the same checkpoint.
  if (!brk.ack) {
    brk.ack = signAuditContinue(client.device.secretKey, {
      kind: 'audit-continue',
      host: client.hostKey,
      boot: client.boot,
      reason: brk.reason as AuditContinueReason,
      clientHead,
      hostHead: brk.hostHead,
      at: client.now(),
    });
    client.save();
  }
  const ack = brk.ack;
  const reply = await client.request({ type: 'audit-continue', ack }, ['audit-checkpoint'], timeoutMs);
  const checkpoint = reply.checkpoint as AuditPoint;
  // The old chain is kept read-only with the break and the signed acknowledgement; never rewritten or deleted by sync.
  client.state.auditEvidence.push({
    host: client.hostKey,
    at: client.now(),
    root: client.state.auditRoot,
    copy: client.state.audit,
    gaps: client.state.auditGaps,
    brk,
    ack,
  });
  client.state.audit = [];
  client.state.auditGaps = [];
  client.state.auditRoot = checkpoint;
  client.state.auditTip = checkpoint;
  // The new segment has not been pulled yet; the old sync time was the old copy's.
  delete client.state.auditSyncedAt;
  client.state.auditHost = client.hostKey;
  client.state.auditBreak = null;
  client.note('audit-continued', { checkpoint });
  client.save();
  return checkpoint;
}
