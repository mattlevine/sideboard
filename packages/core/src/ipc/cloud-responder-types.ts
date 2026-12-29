/**
 * An automation's responder, over the desktop IPC. There is no agent or CLI
 * surface for any of this (docs/system/cloud-automations-responder-setup.md).
 */
import type { CloudKeyWarning } from '../cloud/automation/mac-grant.js';
import type { ResponderDraft } from '../cloud/automation/responder-draft.js';
import type { CommandSaveResult } from './command-types.js';

export type { ResponderDraft, ResponderKeyDraft, ResponderRequestDraft, ResponderToolDraft } from '../cloud/automation/responder-draft.js';

export interface CloudResponderView {
  id: string;
  /** `off`: not set up. `ready`: the cloud holds what was approved. */
  state: 'off' | 'waiting' | 'ready' | 'not-ready';
  status: string;
  approvedAt: number | null;
  /** What is approved now, with no key values; blank before the first approval. */
  draft: ResponderDraft;
  /** Key names this Mac holds a value for. */
  savedKeys: string[];
  warnings: CloudKeyWarning[];
}

export interface CloudResponderApi {
  /** Null while the cloud host cannot run automations: then nothing is shown. */
  getCloudResponder(id: string): Promise<CloudResponderView | null>;
  /** Asks the person in a native dialog listing everything, then signs with this Mac's key. */
  approveCloudResponder(id: string, draft: ResponderDraft): Promise<CommandSaveResult>;
  /** Turning it off needs no approval. */
  stopCloudResponder(id: string): Promise<void>;
}
