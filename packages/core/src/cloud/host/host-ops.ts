import { AUTOMATIONS_FEATURE } from '../automation/types.js';
import type { AppMessage } from '../channel.js';
import { effectiveLogHash, parseLogEntry, type LogEntry, type LogState } from '../revocation-log.js';
import { ledgerHasHead, ledgerTailFrom, type Ledger } from '../host-ledger.js';
import type { AuditEntry } from '../audit-log.js';
import type { CloudMcpPolicyView } from '../mcp-item.js';
import { signHostStatement, verifyAttestation, type LockConfirm } from '../statements.js';
import type { CloudHostStore, VaultItem } from './host-store.js';
import { signInViews } from './host-sign-in.js';
import type { Binding, HostSessionRow } from './cloud-host.js';

/**
 * Operations a client may run inside an authenticated session. There is no
 * other way in: no plaintext operation, and no operation before the
 * handshake (§2.3). What each role may do:
 *
 * - `binding` (owner secret proven, owner not yet committed): `bind`,
 *   `bind-commit`. Nothing else, so a provisional binding serves nothing.
 * - `client` (enrolled): `status`, `sync`, `attest`, `lock` here; `audit` in
 *   host-audit-ops.ts, the journal in host-journal-ops.ts, and operations
 *   (`push`, answers to cards) in host-op-ops.ts. Admission (host-dispatch.ts)
 *   decides first what may run in the host's state.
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
  /** §6.3: how each revoke's kills went. */
  readonly workspaceHooks?: { kills(): Record<string, import('../client/client-state.js').KillCount> } | null;
  /** S3: the MCP broker, for Settings → Cloud's policy view in `status`. */
  readonly mcpBroker?: { policyView(): CloudMcpPolicyView; needsSignIn(): string[] };
  /** Sprites: the stack's connector keys, by item id (`sprites:<connection id>`); names only, the values live at the gateway (§21.23). */
  readonly connectorItems?: { id: string; name: string; project: string }[];
  /** S3b: Settings → Cloud → Assistants (connector.ts). */
  readonly connector?: { view(): import('./connector.js').AssistantsView };
  /** How the host was started: what it can do beyond the handshake's features. */
  readonly opts?: { lists?: readonly string[] };
  /** S4: the person's GitHub App, without its key. */
  readonly github?: { view(): import('../github/app.js').GithubView; check(asked: unknown[]): Promise<import('../github/app.js').GithubView> };
};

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
    // In `status`, not the signed `ready`: an older client hashes only the features it knows.
    ...(!ctx.locked && ctx.opts?.lists?.includes(AUTOMATIONS_FEATURE) ? { features: [AUTOMATIONS_FEATURE] } : {}),
    // S3: the broker's policy and the tools each server last listed; names only.
    ...(!ctx.locked && ctx.mcpBroker ? { mcp: ctx.mcpBroker.policyView(), mcpNeedsSignIn: ctx.mcpBroker.needsSignIn() } : {}),
    // S3b: Assistants on or off, the projects a consent proposes, and the grants (names and hosts, never tokens).
    ...(!ctx.locked && ctx.connector ? { assistants: ctx.connector.view() } : {}),
    // §6.3: per revoked secret, workspaces yet to answer their kill and ones stopped for not answering.
    ...(!ctx.locked && ctx.workspaceHooks ? { kills: ctx.workspaceHooks.kills() } : {}),
    // S4: the GitHub App's name and install link, or null when there is none. Never its key.
    ...(!ctx.locked && ctx.github ? { github: ctx.github.view() } : {}),
    // §22: whether each service is signed in. Never the credential.
    ...(!ctx.locked ? { signIns: signInViews(vault.items as VaultItem[], new Set(ctx.state.revoked)) } : {}),
    // Names, projects and versions only. Values never leave the vault in a status.
    secrets: [
      ...vault.items.map((item) => ({ id: item.id, name: item.name, project: item.project, kind: item.kind, version: item.version })),
      // Connector keys (§21.23), so any device can revoke one; one that is revoked is no longer listed.
      ...(ctx.locked ? [] : (ctx.connectorItems ?? []).filter((c) => !ctx.state.revoked.includes(`${c.id}@1`)).map((c) => ({ ...c, kind: 'connector', version: 1 }))),
    ],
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
    case 'status': {
      // S4: `githubCheck` asks GitHub now whether the app is installed (the listed repos and the workspaces').
      const github = Array.isArray(message.githubCheck) && ctx.github ? await ctx.github.check(message.githubCheck) : null;
      ctx.reply(channel, { ...statusOf(ctx), ...(github ? { github } : {}) });
      return;
    }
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
    case 'lock': {
      ctx.mergeEntries(message.entry ? [message.entry] : [], 'client');
      if (!ctx.locked) return refuse('lock entry not accepted');
      return;
    }
    default:
      return refuse('unknown operation');
  }
}
