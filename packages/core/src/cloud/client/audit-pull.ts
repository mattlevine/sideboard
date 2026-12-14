import { mergeAuditCopy, type AuditEntry } from '../audit-log.js';
import type { AppMessage } from '../channel.js';
import type { CloudClientState } from './client-state.js';

/**
 * Copy the host's audit log in pages (docs/system/self-hosted-cloud.md §2.7).
 * The client's copy is never rewritten. A break is recorded when:
 * - the host's own chain check fails (an edited entry on its volume);
 * - a page does not chain from this copy (the host rewrote history);
 * - the host advertises a head this copy cannot reach (a cut log).
 */
export async function pullAuditPages(client: {
  state: CloudClientState;
  request(message: Record<string, unknown>, replyTypes: string[]): Promise<AppMessage>;
  note(event: string, data: Record<string, unknown>): void;
}): Promise<{ ok: boolean; added: number; breakAt?: number }> {
  const before = client.state.audit.length;
  for (let page = 0; page < 1000; page++) {
    const since = client.state.audit[client.state.audit.length - 1]?.seq ?? 0;
    const reply = await client.request({ type: 'audit', since }, ['audit']);
    const entries = Array.isArray(reply.entries) ? (reply.entries as AuditEntry[]) : [];
    const head = reply.head as { seq: number; hash: string } | null;
    const breakAt = typeof reply.breakAt === 'number' ? reply.breakAt : -1;
    const merged = mergeAuditCopy(client.state.audit, entries);
    client.state.audit = merged.copy;
    const fail = (at: number, reason: string) => {
      client.state.auditBreak = { at, reason };
      client.note('audit-break', { at, reason });
      return { ok: false, added: client.state.audit.length - before, breakAt: at };
    };
    if (!merged.ok) return fail(merged.breakAt, merged.reason);
    if (breakAt >= 0) return fail(breakAt + 1, 'the host’s audit log no longer chains (an entry was edited)');
    const last = client.state.audit[client.state.audit.length - 1];
    if (entries.length === 0 || !head || (last && last.seq >= head.seq)) {
      if (head && (!last || last.seq < head.seq || (last.seq === head.seq && last.hash !== head.hash))) {
        return fail(head.seq, 'the host’s audit log does not match its advertised head');
      }
      return { ok: true, added: client.state.audit.length - before };
    }
  }
  return { ok: true, added: client.state.audit.length - before };
}
