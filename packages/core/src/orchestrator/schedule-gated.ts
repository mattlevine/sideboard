/**
 * A prompt automation's timer and claim when the person's cloud runs it too
 * (docs/system/cloud-automations-prompts.md). Any other one has no gate and
 * fires as it always has.
 */
import { skipScheduleRun } from '../store/schedule-claim.js';
import { readCloudRuns } from '../store/schedule-cloud.js';
import { promptCloudRecord } from '../store/schedule-prompt-cloud.js';
import { scheduleAutoFireAt } from '../store/schedule-health.js';
import type { ScheduledTask } from '../store/schedules.js';
import { gateInstalled, PROMPT_GATE_WAITING_ERROR, scheduleGate, type GateRun, type ScheduleGate } from './schedule-gate.js';

export const PROMPT_HELD_ERROR = 'Not run here. Your cloud runs this automation too, and only Sideboard.app can ask it first.';

/**
 * One the person's cloud can run, in a process with no gate (`sideboard serve`,
 * MCP, the CLI): it cannot tell whether the cloud is running it, so firing here
 * could run it twice.
 */
export function heldForCloud(id: string): boolean {
  return !gateInstalled() && Boolean(readCloudRuns().supportedHost && promptCloudRecord(id)?.hostSpec);
}

export const PROMPT_GATE_BUSY_ERROR = 'Not run now. A run of this automation is still going, here or in your cloud.';

/**
 * The gate a prompt automation fires through when the person's cloud runs it
 * too (schedule-gate.ts). The ticket trigger has no clock the cloud shares.
 */
export function gateFor(task: ScheduledTask): ScheduleGate | null {
  return task.when.kind === 'ticket-assigned' ? null : scheduleGate(task.id);
}

/**
 * When the timer may fire it, or null. A shared one fires at the cloud host's
 * time with no back-off, as a command automation does: held back here, the
 * cloud would take the occurrence for one this Mac missed.
 */
export function timerAt(task: ScheduledTask): number | null {
  if (heldForCloud(task.id)) return null;
  const gate = gateFor(task);
  const at = gate ? gate.dueAt(task.id, Date.parse(task.nextRunAt)) : scheduleAutoFireAt(task);
  return at == null || Number.isNaN(at) ? null : at;
}

/** The claim to fire on, or null: not this time. Run now says why. */
export async function claimFromGate(gate: ScheduleGate, id: string, dueAt: number | undefined): Promise<GateRun | null> {
  const manual = dueAt == null;
  const turn = await gate.claim(id, { manual });
  if (turn.skip) skipScheduleRun(id, new Date(), manual ? null : new Date(dueAt));
  if (turn.run) return turn.run;
  if (manual && !turn.skip) throw new Error(turn.waiting ? PROMPT_GATE_WAITING_ERROR : PROMPT_GATE_BUSY_ERROR);
  return null;
}
