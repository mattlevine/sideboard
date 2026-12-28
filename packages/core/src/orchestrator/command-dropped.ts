/**
 * A chat's queue is emptied by force-stop, archive and purge. Script output
 * still in it was never read, and its state copy is already gone, so it goes to
 * Needs you instead. Any process may do this: it writes reports, not rows.
 */
import { isScriptOutput } from '../composer/script-output.js';
import { listCommandAutomations } from '../store/command-automations.js';
import {
  commandMessageDigest,
  holdSentReport,
  noteCommandReportsChanged,
  saveCommandReport,
} from '../store/command-reports.js';

export const COMMAND_DROPPED_REASON = 'The chat was stopped or archived before it read this.';

export function keepDroppedOutput(threadId: string, queue: readonly string[]): void {
  const dropped = queue.filter(isScriptOutput);
  if (!dropped.length) return;
  try {
    const rows = listCommandAutomations();
    for (const text of dropped) {
      const digest = commandMessageDigest(text);
      if (rows.some((row) => holdSentReport(row.id, digest, COMMAND_DROPPED_REASON))) continue;
      // Edited in the queue, or its report is no longer kept.
      const name = text.split('\n')[1]?.replace(/^Automation: /, '');
      const mine = rows.filter((row) => row.threadId === threadId);
      const row = mine.find((candidate) => candidate.name === name) ?? mine[0];
      if (row) {
        const at = new Date().toISOString();
        saveCommandReport(row.id, { at, sentTo: null, reason: COMMAND_DROPPED_REASON, text });
      }
    }
    noteCommandReportsChanged();
  } catch (err) {
    console.error('command automation output dropped with a queue:', err);
  }
}
