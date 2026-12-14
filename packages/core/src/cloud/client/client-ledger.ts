import { verifyLedgerTail } from '../host-ledger.js';
import { computeLogState, effectiveLogHash } from '../revocation-log.js';
import type { CloudClientState } from './client-state.js';

/**
 * Move the ledger checkpoint forward only along entries that continue it and
 * carry the pinned host's signature. A restored host sends none (it does not
 * contain the checkpoint), so the checkpoint never moves back. Collects the
 * host's `applied` records on the way. Returns true when the state changed.
 */
export function advanceLedger(state: CloudClientState, tail: unknown, hostKey: string | null): boolean {
  if (!hostKey) return false;
  const next = verifyLedgerTail(state.ledgerHead, tail, hostKey);
  if (!next) return false;
  state.ledgerHead = { seq: next.seq, head: next.head };
  state.applied = [...new Set([...state.applied, ...next.applied])];
  if (next.ownerFinal) state.ownerFinal = next.ownerFinal;
  return true;
}

/** The hash over the entries that count, computed from this device's own anchor, as the host does. */
export function effectiveHashOf(state: CloudClientState, host: string): string {
  const computed = computeLogState(state.log, {
    host,
    bootstrapKeys: new Set(state.bootstrapKey ? [state.bootstrapKey] : []),
    applied: new Set(state.applied),
  });
  return effectiveLogHash(state.log, computed);
}
