import { ensureLead } from '../store/global-workspace.js';
import type { Thread } from '../types/thread.js';
import { getOrchestrator } from './orchestrator.js';

/**
 * A new orchestration goal from the person (desktop New orchestration, the
 * phone) goes to the lead instead of opening a peer orchestrator. The lead
 * decides: a workspace, a sub-orchestrator, or doing it itself. Queued, so a
 * turn the lead is already running is not interrupted.
 *
 * Automations and event wakes still call `startOrchestration` directly.
 */
export async function sendToLead(opts: {
  goal: string;
  attachments?: Thread['attachments'];
}): Promise<Thread> {
  const lead = ensureLead();
  const goal = opts.goal.trim() || 'See the attached files.';
  return getOrchestrator().send(lead.id, goal, {
    followUp: 'queue',
    ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
  });
}
