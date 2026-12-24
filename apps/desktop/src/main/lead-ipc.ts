import { ipcMain } from 'electron';
import {
  ensureLead,
  fromPerson,
  isGlobalRepoPath,
  leadAgentInfo,
  replaceLeadMemory,
  saveLeadRole,
  sendToLead,
  startOrchestration,
  undoLeadMemory,
} from '@sideboard-ai/core';

type StartOrchestrationOpts = Parameters<typeof startOrchestration>[0] & {
  /** The sidebar Orchestration +: create a top-level orchestrator, not a request to the lead. */
  newOrchestrator?: boolean;
};

/**
 * New orchestration from the desktop: a Global goal goes to the lead, which
 * decides how to do it (Next 5). The sidebar Orchestration + (`newOrchestrator`)
 * and a pinned-repo orchestration (legacy) still start their own orchestrator.
 */
export function startOrchestrationFromDesktop({ newOrchestrator, ...opts }: StartOrchestrationOpts) {
  const repoPath = opts.repoPath?.trim();
  if (!newOrchestrator && (!repoPath || isGlobalRepoPath(repoPath))) {
    const { goal, attachments, planMode, autonomy } = opts;
    return sendToLead({ goal, attachments, planMode, autonomy });
  }
  return startOrchestration(opts).then((thread) => {
    fromPerson(thread.id, opts.goal); // their goal waits for no turn slot
    return thread;
  });
}

/** The lead is always there: create it at launch, then serve its home view. */
export function registerLeadIpc(): void {
  try {
    ensureLead();
  } catch {
    // No orchestrator-capable agent yet; the first send creates it.
  }
  ipcMain.handle('getLeadAgent', () => leadAgentInfo());
  ipcMain.handle('ensureLeadAgent', () => ensureLead());
  ipcMain.handle('setLeadRole', (_e, role: string) => saveLeadRole(String(role ?? '')));
  ipcMain.handle('setLeadMemory', (_e, text: string) => replaceLeadMemory(String(text ?? '')));
  ipcMain.handle('undoLeadMemory', () => {
    undoLeadMemory();
    return leadAgentInfo();
  });
}
