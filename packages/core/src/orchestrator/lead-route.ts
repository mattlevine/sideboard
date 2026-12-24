import { ensureLead } from '../store/global-workspace.js';
import { fromPerson } from '../store/person-turn.js';
import { updateThread } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import { getOrchestrator } from './orchestrator.js';

/**
 * A new orchestration goal from the person (desktop New orchestration, the
 * phone) goes to the lead instead of opening a peer orchestrator. The lead
 * decides: a workspace, a sub-orchestrator, or doing it itself. Queued, so a
 * turn the lead is already running is not interrupted.
 *
 * Plan mode and autonomy chosen with the request apply to the lead's chat, the
 * same as toggling them on its composer (they stay until changed again). The
 * lead keeps its own agent and model.
 *
 * Automations and event wakes still call `startOrchestration` directly.
 */
export async function sendToLead(opts: {
  goal: string;
  attachments?: Thread['attachments'];
  planMode?: boolean;
  autonomy?: Thread['autonomy'];
}): Promise<Thread> {
  const lead = ensureLead();
  const patch: Partial<Thread> = {};
  if (opts.planMode !== undefined && opts.planMode !== lead.planMode) patch.planMode = opts.planMode;
  if (opts.autonomy && opts.autonomy !== lead.autonomy) patch.autonomy = opts.autonomy;
  if (Object.keys(patch).length > 0) updateThread(lead.id, patch);
  const goal = opts.goal.trim() || 'See the attached files.';
  return getOrchestrator().send(lead.id, fromPerson(lead.id, goal), {
    followUp: 'queue',
    ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
  });
}
