import { ipcMain } from 'electron';
import {
  ensureLead,
  isGlobalRepoPath,
  leadAgentInfo,
  leadHomeInfo,
  replaceLeadMemory,
  saveLeadRole,
  sendToLead,
  setLeadBriefing,
  startOrchestration,
  syncLeadBriefing,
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
  try {
    // The daily briefing follows the lead if it moved while the app was closed.
    syncLeadBriefing();
  } catch {
    // Retried on every getLeadAgent.
  }
  // Also re-run whenever orchestration chats change (useLeadAgentId), which keeps the briefing on the live lead.
  ipcMain.handle('getLeadAgent', () => leadHomeInfo());
  ipcMain.handle('setLeadBriefing', (_e, input: { enabled?: unknown; time?: unknown }) =>
    setLeadBriefing({
      enabled: input?.enabled === true,
      ...(typeof input?.time === 'string' ? { time: input.time } : {}),
    }),
  );
  ipcMain.handle('ensureLeadAgent', () => ensureLead());
  ipcMain.handle('setLeadRole', (_e, role: string) => saveLeadRole(String(role ?? '')));
  ipcMain.handle('setLeadMemory', (_e, text: string) => replaceLeadMemory(String(text ?? '')));
  ipcMain.handle('undoLeadMemory', () => {
    undoLeadMemory();
    return leadAgentInfo();
  });
}
