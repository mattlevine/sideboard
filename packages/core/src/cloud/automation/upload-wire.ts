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
  | { cmd: 'remove'; id: string };

/** Sent as the Mac's version when a named file cannot be read. */
export const UNREADABLE_VERSION = 'unreadable';

export interface HostAutomationRow {
  id: string;
  grantHash: string;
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
