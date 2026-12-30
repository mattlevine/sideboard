import { isRevocation, logHash, type LogState } from '../revocation-log.js';
import { ledgerFind } from '../host-ledger.js';
import { signHostStatement } from '../statements.js';
import type { CloudHost } from './cloud-host.js';
import { resolveCard, resolveCards } from './host-journal-ops.js';
import { effectiveMcpGrants, pruneMcpGrants } from './mcp-vault.js';
import { isSignInService, signInAskId } from '../sign-in.js';
import { codexSignIns } from './codex-sign-in.js';
import { stopResponding } from './host-automation-respond.js';
import { automationsOf } from './host-automation-run.js';
import { connectionServiceOf } from '../connection-item.js';
import { retireConnections } from './connection-release.js';

/**
 * What the merged revocation log means for the host, applied at once and again
 * at every boot (a crash between saving the log and these effects must not
 * leave a revoked secret in the vault or a lock unapplied):
 * - a removed client's live session is closed;
 * - a revoked secret version leaves the vault;
 * - a lock wipes and stops the host;
 * - every revocation (secret or connector) and lock it put in force is recorded in the ledger as
 *   `applied`, so no later, stale removal can take it back (§2.7).
 */
export function applyEffects(host: CloudHost, prior: LogState, opts: { boot?: boolean } = {}): void {
  const state = host.state;
  if (state.ownerConflict) {
    host.hold = true;
    host.audit('owner-conflict', { reason: 'two owners for this host; staying in hold' });
  }
  if (state.owner && !prior.owner && host.relayMerged) host.recordOwnerFinal();
  if (!opts.boot) {
    for (const device of state.removed) if (!prior.removed.includes(device)) host.audit('client-removed', { client: device });
  }
  for (const [channel, row] of host.sessions) {
    if (row.role === 'client' && row.client && !state.enrolled.includes(row.client)) {
      host.audit('session-closed', { client: row.client, reason: 'removed' });
      host.closeChannel(channel, 'removed');
    }
  }
  const revoked = new Set(state.revoked);
  const vault = host.locked ? null : host.store.vault();
  if (vault) {
    const keep = vault.items.filter((item) => !revoked.has(`${item.id}@${item.version}`));
    if (keep.length !== vault.items.length) {
      const gone = vault.items.filter((item) => !keep.includes(item));
      for (const item of gone) host.audit('secret-revoked', { id: item.id, name: item.name, project: item.project, version: item.version });
      // A revoked sign-in is not asked about until a turn needs one.
      for (const item of gone) if (item.kind === 'sign-in' && isSignInService(item.harness)) resolveCard(host, signInAskId(item.harness), 'revoked');
      // ChatGPT's login is also ended at OpenAI and taken out of the running workspaces (§22.3).
      for (const item of gone) if (item.kind === 'sign-in' && item.harness === 'codex' && !host.locked) codexSignIns(host).drop(item);
      // Receipts and the broker's state stay; a revoked MCP server's own grant goes with it (S3).
      const { next, dropped } = pruneMcpGrants(vault, keep);
      host.store.saveVault(retireConnections(next, gone));
      host.mcpBroker?.grantsDropped(dropped);
      // §6.3: revoke reaches running machines; their launches end and the next launch lacks the key.
      // An MCP server never reaches a machine: the broker refuses it on the next request and aborts its streams (S3).
      // Nor does a connected token: the host adds it per request, so it stops at the next one (§28.3).
      const onMachines = gone.filter((i) => i.kind !== 'mcp' && !(i.kind === 'connector' && connectionServiceOf(i.id)));
      // A sign-in ends only its own harness's launches.
      if (onMachines.length > 0) host.workspaceHooks?.revoked(onMachines.map((i) => ({ project: i.project, name: i.name, secret: `${i.id}@${i.version}`, ...(i.kind === 'sign-in' && i.harness ? { harness: i.harness } : {}) })));
    }
  }
  // Sprites connector keys (§21.23): not in the vault, so a newly revoked one ends its project's running launches here,
  // as a vault key does, whether or not the Mac (which deletes the connection) is online.
  if (!host.locked && !opts.boot) {
    const before = new Set(prior.revoked);
    const goneConnectors = host.connectorItems.filter((c) => revoked.has(`${c.id}@1`) && !before.has(`${c.id}@1`));
    for (const c of goneConnectors) host.audit('secret-revoked', { id: c.id, name: c.name, project: c.project, version: 1 });
    if (goneConnectors.length > 0) host.workspaceHooks?.revoked(goneConnectors.map((c) => ({ project: c.project, name: c.name, secret: `${c.id}@1` })));
  }
  // F2: running workspaces learn of a device added or removed at once.
  if (!host.locked && !opts.boot) host.sendDevices();
  // S3b (§17.5): every revoke-connector is marked in the connector's store and fsynced here, before
  // the log-ack that follows this merge is signed; in-flight calls of that grant answer 401.
  host.connector?.applyLog();
  const effective = host.logEntries.filter((e) => state.valid.has(e.id) && isRevocation(e.kind)).map((e) => e.id);
  const known = host.appliedIds();
  const fresh = effective.filter((id) => !known.has(id));
  if (fresh.length > 0) host.recordApplied(fresh);
  if (state.locked && !host.locked) lockNow(host);
}

/**
 * Lock my cloud, host half: wipe, record, then send the signed lock statement
 * to every live session (whichever path brought the lock entry) and stop answering.
 */
export function lockNow(host: CloudHost) {
  host.locked = true;
  host.hold = true;
  host.mcpBroker?.endAll('locked');
  // S4: held merges fail and every GitHub token is ended; the app's key goes with the vault.
  host.github?.endAll();
  // S2: every launch ends, every machine is told to kill its agents and is stopped through the pool.
  const machinesStopped = host.workspaceHooks?.lock() ?? 0;
  // Automations' Sprites are not workspaces: they are stopped by their own runner (cloud automations).
  void automationsOf(host)?.stopAll('Lock my cloud').catch(() => 0);
  stopResponding(host, null);
  // Every MCP grant, refreshed or as pushed, is collected before the wipe and revoked upstream (§2.7, §6.3).
  let grants: ReturnType<typeof effectiveMcpGrants> = [];
  try {
    grants = effectiveMcpGrants(host.store.vault());
  } catch {
    // No readable vault: nothing to revoke.
  }
  // S3b: every assistant grant revoked and the connector's tunnel closed, before the statement says so (§17.5).
  const connector = host.connector?.lock() ?? { grantsRevoked: 0, tunnel: Promise.resolve(true) };
  host.store.wipeSecrets();
  host.mcpBroker?.grantsDropped(grants);
  host.store.markLocked();
  resolveCards(host, 'locked');
  if (!ledgerFind(host.ledger, 'lock').length) host.appendLedger('lock', { lockIds: host.state.lockIds.join(',') });
  const body = {
    kind: 'lock-confirm' as const,
    host: host.identity.publicKey,
    boot: host.boot,
    logHash: logHash(host.logEntries),
    lockIds: host.state.lockIds,
    machinesStopped,
    vaultDeleted: true,
    upstreamRevocations: grants.length,
    connector: { grantsRevoked: connector.grantsRevoked, tunnelClosed: false },
    answering: false as const,
    time: host.now(),
    ...(host.spritesStack ? { macHalf: 'sprites' as const } : {}),
  };
  // S3b: "tunnel closed" only once the connector child has exited, within a bounded wait (§17.5); then the statement is signed.
  host.lockSigned = connector.tunnel.then((tunnelClosed) => {
    body.connector.tunnelClosed = tunnelClosed;
    host.audit('locked', { lockIds: host.state.lockIds, machinesStopped, vaultDeleted: true, upstreamRevocations: grants.length, connectorGrantsRevoked: connector.grantsRevoked, tunnelClosed });
    host.lockStatement = signHostStatement(host.identity.secretKey, body);
    for (const [channel, row] of host.sessions) {
      if (row.role === 'pending') continue;
      host.reply(channel, { type: 'lock-confirmed', statement: host.lockStatement });
    }
    // Let the confirmations flush through the relay, then stop answering for good.
    setTimeout(() => {
      for (const [channel] of host.sessions) host.closeChannel(channel, 'locked');
      host.stop();
    }, 300).unref?.();
  });
  return body;
}
