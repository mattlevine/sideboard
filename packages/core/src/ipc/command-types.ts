/** Command automations over the desktop IPC. There is no agent surface for any write here. */
import type { CommandAutomation } from '../store/command-automations.js';
import type { CloudAutomationApi } from './cloud-automation-types.js';
import type { CommandDraft } from '../store/command-definition.js';
import type { CommandChanges, CommandProposal } from '../store/command-proposals.js';
import type { CommandReport } from '../store/command-reports.js';
import type { HistoryRun } from '../store/cloud-alerts.js';

export interface CommandAutomationView extends Omit<CommandAutomation, 'seal' | 'pendingRun' | 'runs'> {
  /** This Mac's runs and the cloud's, newest first. */
  runs: Array<CommandAutomation['runs'][number] & Pick<HistoryRun, 'cloud' | 'alert'>>;
  running: boolean;
  /** Why it cannot run now: changed outside Sideboard. */
  blocked: string | null;
  /** Its chat is archived or gone, so output waits in Needs you. */
  chatGone: boolean;
  /** Output that could not go to a chat, until dismissed. */
  waiting: { count: number; latest: CommandReport | null };
}

export interface CommandProposalView extends CommandProposal {
  /** The automation it changes; null for a new one, or one that is gone. */
  targetName: string | null;
  /** What the automation would be: what it is now, with the changes. */
  draft: CommandChanges;
  /** One line for each change. */
  lines: string[];
}

/** `saved: false` when the person cancelled the confirmation. */
export interface CommandSaveResult {
  saved: boolean;
}

export interface CommandAutomationApi extends CloudAutomationApi {
  listCommandAutomations(): Promise<CommandAutomationView[]>;
  listCommandProposals(): Promise<CommandProposalView[]>;
  /** Which automations have a previous version, by id, and what kind it is. */
  listRestorableAutomations(): Promise<Record<string, 'command' | 'prompt'>>;
  /** Go back to the previous confirmed version. Asks first. */
  restoreAutomation(id: string): Promise<CommandSaveResult>;
  /** Asks the person in a native dialog before anything is written. */
  saveCommandAutomation(draft: CommandDraft, id?: string | null, proposalId?: string | null): Promise<CommandSaveResult>;
  setCommandAutomationEnabled(id: string, enabled: boolean, proposalId?: string | null): Promise<CommandSaveResult>;
  deleteCommandAutomation(id: string, proposalId?: string | null): Promise<CommandSaveResult>;
  runCommandAutomation(id: string): Promise<CommandAutomationView>;
  dismissCommandProposal(id: string): Promise<void>;
  /** Kept output of runs that were not quiet, newest first. */
  listCommandReports(id: string): Promise<CommandReport[]>;
  dismissCommandReports(id: string): Promise<void>;
}
