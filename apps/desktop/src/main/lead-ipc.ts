import { ipcMain } from 'electron';
import {
  ensureLead,
  isGlobalRepoPath,
  leadAgentInfo,
  replaceLeadMemory,
  saveLeadAnswersWorkerAsks,
  saveLeadRole,
  sendToLead,
  startOrchestration,
  undoLeadMemory,
} from '@sideboard-ai/core';

type StartOrchestrationOpts = Parameters<typeof startOrchestration>[0];

/**
 * New orchestration from the desktop: a Global goal goes to the lead, which
 * decides how to do it (Next 5). A pinned-repo orchestration (legacy) still
 * starts on its own.
 */
export function startOrchestrationFromDesktop(opts: StartOrchestrationOpts) {
  const repoPath = opts.repoPath?.trim();
  if (!repoPath || isGlobalRepoPath(repoPath)) {
    const { goal, attachments, planMode, autonomy } = opts;
    return sendToLead({ goal, attachments, planMode, autonomy });
  }
  return startOrchestration(opts);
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
  ipcMain.handle('setLeadAnswersWorkerAsks', (_e, on: unknown) => saveLeadAnswersWorkerAsks(on === true));
  ipcMain.handle('undoLeadMemory', () => {
    undoLeadMemory();
    return leadAgentInfo();
  });
}
