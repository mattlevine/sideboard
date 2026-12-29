import { checkOwnerProof } from '../keys.js';
import type { HostAuth } from '../channel.js';
import { effectiveLogHash } from '../revocation-log.js';
import { ledgerTailFrom, verifyLedgerEntry } from '../host-ledger.js';
import type { CloudHost, HostSessionRow } from './cloud-host.js';
import { welcomeFeatures } from './host-automation-wiring.js';

/**
 * Who may open a session (docs/system/self-hosted-cloud.md §2.3). The client's
 * signature over the transcript is already checked; this decides the rest:
 * - owner mode: only while no owner is committed, only with a valid owner
 *   proof for the secret this host holds now;
 * - enrolled mode: only after the binding, only for a key on the client list.
 * Every refusal is audited.
 */
function refuse(host: CloudHost, channel: string, auth: HostAuth, reason: string): void {
  host.audit('handshake-refused', { client: auth.client, mode: auth.mode, reason });
  host.reply(channel, { type: 'refused', reason });
  host.closeChannel(channel, reason);
}

export function admitClient(host: CloudHost, channel: string, row: HostSessionRow, auth: HostAuth): void {
  // A client's copy of owner-bound binds only with evidence of the commit: the relay's copy,
  // or this host's own signed owner-final record that the client kept (a restored host).
  const evidence = verifyLedgerEntry(auth.message.ownerFinal, host.identity.publicKey);
  if (evidence?.kind === 'owner-final' && typeof evidence.data.entryId === 'string' && evidence.data.entryId) host.markCommitted(evidence.data.entryId);
  if (Array.isArray(auth.message.entries)) host.mergeEntries(auth.message.entries, 'client');
  const head = auth.message.ledgerHead as { seq?: unknown; head?: unknown } | undefined;
  if (head && typeof head.seq === 'number' && typeof head.head === 'string') row.ledgerHead = { seq: head.seq, head: head.head };
  if (host.locked) return refuse(host, channel, auth, 'locked');
  if (auth.mode === 'owner') {
    if (host.binding === 'bound') return refuse(host, channel, auth, 'owner_bound');
    if (!host.opts.ownerSecret) return refuse(host, channel, auth, 'no owner secret on this host');
    if (!checkOwnerProof(host.opts.ownerSecret, auth.transcript, auth.message.proof)) {
      return refuse(host, channel, auth, 'owner proof rejected');
    }
    host.audit('owner-secret-checked', { client: auth.client });
    if (host.opts.crashAt === 'after-owner-check') return host.crash();
    row.role = 'binding';
    row.client = auth.client;
    row.session.accept();
    host.reply(channel, { type: 'welcome', role: 'binding', binding: host.binding, boot: host.boot, ...welcomeFeatures(host) });
    return;
  }
  if (host.binding !== 'bound') return refuse(host, channel, auth, 'waiting for approval');
  if (!host.state.enrolled.includes(auth.client)) return refuse(host, channel, auth, 'not enrolled');
  row.role = 'client';
  row.client = auth.client;
  row.session.accept();
  host.audit('client-session', { client: auth.client });
  const theirs = new Set((Array.isArray(auth.message.entries) ? auth.message.entries : []).map((e) => (e as { id?: string }).id));
  host.reply(channel, {
    type: 'welcome',
    role: auth.client === host.state.owner ? 'owner' : 'client',
    hold: host.hold,
    boot: host.boot,
    missing: host.logEntries.filter((e) => !theirs.has(e.id)),
    logHash: effectiveLogHash(host.logEntries, host.state),
    ledger: { seq: host.ledger.seq, head: host.ledger.head },
    // Only entries after the client's own checkpoint, and none if this host does not contain it (rolled back).
    ledgerTail: ledgerTailFrom(host.ledger, row.ledgerHead),
    auditHead: host.auditHead,
    ...welcomeFeatures(host),
  });
}
