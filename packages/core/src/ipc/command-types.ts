/** Command automations over the desktop IPC. There is no agent surface for any write here. */
import type { CommandAutomation } from '../store/command-automations.js';
import type { CommandDraft } from '../store/command-definition.js';
import type { CommandProposal } from '../store/command-proposals.js';

export interface CommandAutomationView extends Omit<CommandAutomation, 'seal' | 'pendingRun'> {
  running: boolean;
  /** Why it cannot run now: changed outside Sideboard, or its chat is gone. */
  blocked: string | null;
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
}
