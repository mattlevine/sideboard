/**
 * What the owner Mac sends the cloud host about an automation
 * (docs/system/cloud-automations-grant.md), inside their end-to-end session
 * only: the relay sees none of it. A command goes in parts (`automation-part`),
 * the list is read with `automation-list`.
 */
import type { SignedGrant, SignedSet } from './grant.js';
import type { AutomationFile } from './types.js';

export type AutomationCommand =
  /** A new or changed approval, with everything a run needs. */
  | { cmd: 'put'; approval: SignedGrant; set: SignedSet; files: AutomationFile[]; keys: Record<string, string>; paused: boolean }
  /** A new set of the source files under the same approval. */
  | { cmd: 'version'; set: SignedSet; files: AutomationFile[] }
  | { cmd: 'keys'; id: string; keys: Record<string, string> }
  /** The version on the Mac now, sent or not. */
  | { cmd: 'seen'; id: string; version: string }
  | { cmd: 'pause'; id: string; paused: boolean }
  /** `at`: when. No approval from before it is taken again. */
  | { cmd: 'remove'; id: string; at: number };

/** Sent as the Mac's version when a named file cannot be read. */
export const UNREADABLE_VERSION = 'unreadable';

/** The host's refusal of a set signed no later than one it took. The Mac does not send that one again either. */
export const NEWER_SET = 'your cloud host already has a newer set of these files';

/** The host's refusal of an approval it has moved past. The Mac does not send that one again. */
export const STALE_APPROVAL = 'your cloud host has taken a newer approval, or a stop, since this one';

export interface HostAutomationRow {
  id: string;
  grantHash: string;
  /** When the held approval was made, and when the newest set taken was signed (0: none). */
  approvedAt: number;
  setAt: number;
  /** The set the cloud runs. */
  version: string | null;
  /** What the Mac last said it has. */
  macVersion: string | null;
  paused: boolean;
  /** It can run. */
  ready: boolean;
  /** Why not: what the host does not hold. */
  missing: string[];
}

/** The cloud runs something else than the Mac has: a set that never arrived, or one it could not take. */
export const isBehind = (row: Pick<HostAutomationRow, 'version' | 'macVersion'>): boolean =>
  row.macVersion !== null && row.macVersion !== row.version;
