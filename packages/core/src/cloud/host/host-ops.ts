import type { AppMessage } from '../channel.js';
import { effectiveLogHash, parseLogEntry, type LogEntry, type LogState } from '../revocation-log.js';
import { auditBreakIndex } from '../audit-log.js';
import { ledgerHasHead, ledgerTailFrom, type Ledger } from '../host-ledger.js';
import type { AuditEntry } from '../audit-log.js';
import { signHostStatement, verifyAttestation, type LockConfirm } from '../statements.js';
import type { CloudHostStore, VaultItem } from './host-store.js';
import type { Binding, HostSessionRow } from './cloud-host.js';

/**
 * Operations a client may run inside an authenticated session. There is no
 * other way in: no plaintext operation, and no operation before the
 * handshake (§2.3). What each role may do:
 *
 * - `binding` (owner secret proven, owner not yet committed): `bind`,
 *   `bind-commit`. Nothing else, so a provisional binding serves nothing.
 * - `client` (enrolled): `status`, `sync`, `attest`, `audit`, `lock`; the owner
 *   also `push`. While in hold, nothing that releases or accepts a secret runs.
 */

export type HostOpContext = {
  readonly identity: { secretKey: string; publicKey: string };
  readonly boot: string;
  readonly store: CloudHostStore;
  logEntries: LogEntry[];
  ledger: Ledger;
  state: LogState;
  hold: boolean;
  locked: boolean;
  relayMerged: boolean;
  ledgerDiverged: boolean;
  readonly binding: Binding;
  readonly sessions: Map<string, HostSessionRow>;
  now(): number;
  audit(event: string, data: AuditEntry['data']): void;
  reply(channel: string, message: Record<string, unknown>): void;
  closeChannel(channel: string, reason: string): void;
  mergeEntries(raws: unknown[], source: string): string[];
  fetchRelayLog(): Promise<{ entries: unknown[]; ledger: string | null } | null>;
  writeProvisional(owner: string): void;
  markCommitted(entryId: string): void;
  recordOwnerFinal(): void;
  leaveHold(client: string): void;
  lockNow(): Omit<LockConfirm, 'sig'>;
};

const MAX_PUSH = 500;
export const AUDIT_PAGE = 500;
const MAX_VALUE = 64 * 1024;
const KINDS = new Set<VaultItem['kind']>(['env', 'cli', 'connector', 'mcp', 'harness']);

function parseItem(raw: unknown): VaultItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);
  const id = str(r.id, 300);
  const name = str(r.name, 200);
  const value = str(r.value, MAX_VALUE);
  const project = typeof r.project === 'string' && r.project.length <= 1024 ? r.project : null;
  const version = typeof r.version === 'number' && Number.isSafeInteger(r.version) && r.version >= 1 ? r.version : null;
  if (!id || !name || !value || project === null || version === null) return null;
  if (typeof r.kind !== 'string' || !KINDS.has(r.kind as VaultItem['kind'])) return null;
  return { id, name, value, project, version, kind: r.kind as VaultItem['kind'], cloudOnly: r.cloudOnly === true };
}

function statusOf(ctx: HostOpContext): Record<string, unknown> {
  const vault = ctx.locked ? { items: [] } : ctx.store.vault();
  return {
    type: 'status',
    binding: ctx.binding,
    hold: ctx.hold,
    locked: ctx.locked,
    boot: ctx.boot,
    logHash: effectiveLogHash(ctx.logEntries, ctx.state),
    owner: ctx.state.owner,
    enrolled: ctx.state.enrolled,
    ledger: { seq: ctx.ledger.seq, head: ctx.ledger.head },
    ledgerDiverged: ctx.ledgerDiverged,
    ownerConflict: ctx.state.ownerConflict,
    // Names, projects and versions only. Values never leave the vault in a status.
    secrets: vault.items.map((item) => ({ id: item.id, name: item.name, project: item.project, kind: item.kind, version: item.version })),
  };
}

export async function handleClientOp(ctx: HostOpContext, channel: string, row: HostSessionRow, message: AppMessage): Promise<void> {
  const refuse = (reason: string) => {
    ctx.audit('op-refused', { op: message.type, client: row.client, reason });
    ctx.reply(channel, { type: 'error', op: message.type, message: reason });
  };
  if (ctx.locked) return refuse('locked');

  if (row.role === 'binding') {
    if (message.type === 'bind') {
      ctx.writeProvisional(row.client!);
      ctx.reply(channel, { type: 'bind-provisional' });
      return;
    }
    if (message.type === 'bind-commit') {
      const entry = parseLogEntry(message.entry);
      if (!entry || entry.kind !== 'owner-bound' || entry.device !== row.client || entry.host !== ctx.identity.publicKey) {
        return refuse('not this session’s owner-bound entry');
      }
      // The commit point is the relay's copy (§2.7). Confirm it there, not on the client's word.
      const relay = await ctx.fetchRelayLog();
      const relayOwner = relay?.entries
        .map((e) => parseLogEntry(e))
        .find((e): e is LogEntry => e !== null && e.kind === 'owner-bound' && e.host === ctx.identity.publicKey);
      if (!relayOwner) return refuse('the relay has not stored the owner-bound entry');
      // The commit is this exact entry, not any entry by the same key.
      if (relayOwner.device === row.client && relayOwner.id !== entry.id) return refuse('the relay holds a different owner-bound entry');
      if (relayOwner.device !== row.client) {
        ctx.mergeEntries([relayOwner], 'relay');
        ctx.audit('owner-claimed-elsewhere', { client: row.client, owner: relayOwner.device });
        ctx.reply(channel, { type: 'claimed', owner: relayOwner.device });
        ctx.closeChannel(channel, 'claimed');
        return;
      }
      ctx.mergeEntries([entry], 'relay');
      ctx.markCommitted(entry.id);
      if (ctx.state.owner !== row.client) return refuse('owner-bound entry was not accepted');
      ctx.recordOwnerFinal();
      row.role = 'client';
      ctx.reply(channel, { type: 'bound', owner: row.client, logHash: effectiveLogHash(ctx.logEntries, ctx.state) });
      return;
    }
    return refuse('only the owner binding runs before approval');
  }

  switch (message.type) {
    case 'status':
      ctx.reply(channel, statusOf(ctx));
      return;
    case 'sync': {
      const raws = Array.isArray(message.entries) ? message.entries : [];
      ctx.mergeEntries(raws, 'client');
      const have = new Set([
        ...raws.map((e) => (e as { id?: string }).id),
        ...(Array.isArray(message.have) ? (message.have as unknown[]).filter((id): id is string => typeof id === 'string') : []),
      ]);
      // Acknowledge only entries that count now: never a revoke a removal made ineffective.
      const ids = raws.map((e) => (e as { id?: string }).id).filter((id): id is string => typeof id === 'string' && ctx.state.valid.has(id));
      const ack = signHostStatement(ctx.identity.secretKey, {
        kind: 'log-ack',
        host: ctx.identity.publicKey,
        boot: ctx.boot,
        logHash: effectiveLogHash(ctx.logEntries, ctx.state),
        ids,
        time: ctx.now(),
      });
      ctx.reply(channel, { type: 'synced', missing: ctx.logEntries.filter((e) => !have.has(e.id)), logHash: ack.logHash, ack, hold: ctx.hold });
      return;
    }
    case 'attest': {
      const body = {
        host: ctx.identity.publicKey,
        boot: ctx.boot,
        logHash: String(message.logHash ?? ''),
        ledgerSeq: Number(message.ledgerSeq ?? -1),
        ledgerHead: String(message.ledgerHead ?? ''),
      };
      if (!verifyAttestation(row.client!, body, message.sig)) return refuse('attestation signature rejected');
      if (body.logHash !== effectiveLogHash(ctx.logEntries, ctx.state)) return refuse('log differs; sync first');
      if (!ctx.relayMerged) return refuse('relay copies not merged yet');
      if (ctx.ledgerDiverged || ctx.state.ownerConflict) return refuse('ledger or owner conflict; needs you');
      const head = row.ledgerHead ?? { seq: body.ledgerSeq, head: body.ledgerHead };
      if (head.seq > 0 && !ledgerHasHead(ctx.ledger, head)) return refuse('this host is behind your ledger head');
      ctx.leaveHold(row.client!);
      ctx.reply(channel, { type: 'attested', hold: false, ledger: { seq: ctx.ledger.seq, head: ctx.ledger.head }, ledgerTail: ledgerTailFrom(ctx.ledger, row.ledgerHead) });
      return;
    }
    case 'audit': {
      // Paged. The head and the host's own chain check let a client tell a short page from a cut log.
      const since = typeof message.since === 'number' ? message.since : 0;
      const all = ctx.store.audit();
      const last = all[all.length - 1];
      ctx.reply(channel, {
        type: 'audit',
        entries: all.filter((e) => e.seq > since).slice(0, AUDIT_PAGE),
        head: last ? { seq: last.seq, hash: last.hash } : null,
        breakAt: auditBreakIndex(all),
      });
      return;
    }
    case 'push': {
      if (row.client !== ctx.state.owner) return refuse('only the owner Mac pushes secrets');
      if (ctx.hold) return refuse('in hold until a client attests');
      const raws = Array.isArray(message.items) ? message.items.slice(0, MAX_PUSH) : [];
      const vault = ctx.store.vault();
      const stored: string[] = [];
      const refused: { id: string; reason: string }[] = [];
      const revoked = new Set(ctx.state.revoked);
      for (const raw of raws) {
        const item = parseItem(raw);
        if (!item) {
          refused.push({ id: String((raw as { id?: unknown })?.id ?? ''), reason: 'invalid item' });
          continue;
        }
        if (revoked.has(`${item.id}@${item.version}`)) {
          refused.push({ id: item.id, reason: 'that version is revoked' });
          continue;
        }
        const at = vault.items.findIndex((v) => v.id === item.id);
        if (at >= 0 && vault.items[at]!.version >= item.version) {
          refused.push({ id: item.id, reason: 'not newer than the stored version' });
          continue;
        }
        if (at >= 0) vault.items[at] = item;
        else vault.items.push(item);
        stored.push(item.id);
        ctx.audit('secret-pushed', { id: item.id, name: item.name, project: item.project, kind: item.kind, version: item.version });
      }
      if (stored.length > 0) ctx.store.saveVault(vault);
      for (const r of refused) ctx.audit('push-refused', { id: r.id, reason: r.reason });
      ctx.reply(channel, { type: 'pushed', stored, refused });
      return;
    }
    case 'lock': {
      ctx.mergeEntries(message.entry ? [message.entry] : [], 'client');
      if (!ctx.locked) return refuse('lock entry not accepted');
      return;
    }
    default:
      return refuse('unknown operation');
  }
}
