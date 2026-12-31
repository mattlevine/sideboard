/**
 * Cloud runs of a command automation, over the desktop IPC. There is no agent
 * or CLI surface for any of this (docs/system/cloud-automations-grant.md).
 */
import type { CloudKeyWarning, CloudRunsDraft } from '../cloud/automation/mac-grant.js';
import type { CloudResponderApi } from './cloud-responder-types.js';
import type { CommandSaveResult } from './command-types.js';
import type { CloudPromptApi } from './cloud-prompt-types.js';

export type { CloudKeyWarning, CloudRunsDraft } from '../cloud/automation/mac-grant.js';

export interface CloudRunsView {
  id: string;
  /**
   * `off`: not set up. `ready`: its last cloud run worked. `untried`: the cloud holds what the Mac has and has not
   * run it. `failed`: the last run, or the last version's test, did not work. `unreached`: this Mac cannot reach
   * the cloud.
   */
  state: 'off' | 'ready' | 'untried' | 'failed' | 'waiting' | 'behind' | 'paused' | 'not-ready' | 'unreached';
  /** How it stands, in words. */
  status: string;
  /** Changes to the automation the cloud does not have until approved again. */
  changes: string[];
  approvedAt: number | null;
  /** What is approved now; blank before the first approval. */
  draft: CloudRunsDraft;
  /** The automation's own, shown beside what is typed here. */
  keyNames: string[];
  stateFiles: string[];
  warnings: CloudKeyWarning[];
}

export interface CloudAutomationApi extends CloudResponderApi, CloudPromptApi {
  /** Null while the cloud host cannot run automations, or for any other kind: then nothing is shown. */
  getCloudRuns(id: string): Promise<CloudRunsView | null>;
  /** Asks the person in a native dialog listing everything, then signs with this Mac's key. */
  approveCloudRuns(id: string, draft: CloudRunsDraft): Promise<CommandSaveResult>;
  /** The projects a prompt automation may name. Null unless the cloud host can run prompt automations. */
  listAutomationProjects(): Promise<{ path: string; name: string }[] | null>;
  /** Stopping needs no approval. */
  stopCloudRuns(id: string): Promise<void>;
  /** Keys that expire within 14 days. */
  listCloudKeyWarnings(): Promise<CloudKeyWarning[]>;
}
