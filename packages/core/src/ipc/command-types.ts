/** Command automations over the desktop IPC. There is no agent surface for any write here. */
import type { CommandAutomation } from '../store/command-automations.js';
import type { CommandDraft } from '../store/command-definition.js';
import type { CommandProposal } from '../store/command-proposals.js';
import type { CommandReport } from '../store/command-reports.js';

export interface CommandAutomationView extends Omit<CommandAutomation, 'seal' | 'pendingRun'> {
  running: boolean;
  /** Why it cannot run now: changed outside Sideboard. */
  blocked: string | null;
  /** Its chat is archived or gone, so output waits in Needs you. */
  chatGone: boolean;
  /** Output that could not go to a chat, until dismissed. */
  waiting: { count: number; latest: CommandReport | null };
}

/** `saved: false` when the person cancelled the confirmation. */
export interface CommandSaveResult {
  saved: boolean;
}

export interface CommandAutomationApi {
  listCommandAutomations(): Promise<CommandAutomationView[]>;
  listCommandProposals(): Promise<CommandProposal[]>;
  /** Asks the person in a native dialog before anything is written. */
  saveCommandAutomation(draft: CommandDraft, id?: string | null, proposalId?: string | null): Promise<CommandSaveResult>;
  setCommandAutomationEnabled(id: string, enabled: boolean): Promise<CommandSaveResult>;
  deleteCommandAutomation(id: string): Promise<CommandSaveResult>;
  runCommandAutomation(id: string): Promise<CommandAutomationView>;
  dismissCommandProposal(id: string): Promise<void>;
  /** Kept output of runs that were not quiet, newest first. */
  listCommandReports(id: string): Promise<CommandReport[]>;
  dismissCommandReports(id: string): Promise<void>;
}
