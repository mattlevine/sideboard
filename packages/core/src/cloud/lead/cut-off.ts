import { CUT_OFF_NOTE_PREFIX } from '../../threads/injected-notices.js';
import type { Thread } from '../../types/thread.js';
import type { LeadTurns } from './mac-lead-types.js';

/** Why a quit ended a fenced turn. Opening Sideboard again before a slot frees takes a queued one out of the line. */
export const quitWhy = (queued: boolean | undefined): string =>
  queued ? 'Sideboard quit; your cloud continues it if a slot frees before you open Sideboard again' : 'Sideboard quit, and your cloud continues it';

/** End this Mac's turns among `running`, saying why in each chat. The ids of those ended. */
export function cutOffTurns(turns: LeadTurns, running: Thread[], why: string, at: number): string[] {
  const cut: string[] = [];
  for (const t of running) {
    if (!turns.own(t)) continue;
    turns.stop(t.id, why);
    turns.note(t.id, `${CUT_OFF_NOTE_PREFIX} at ${new Date(at).toISOString()}: ${why}. A command it was running may or may not have finished; check before repeating anything that pushes, merges, sends or deploys.`);
    cut.push(t.id);
  }
  return cut;
}
