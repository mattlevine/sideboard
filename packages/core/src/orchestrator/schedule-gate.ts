/**
 * The owner Mac's side of "each firing happens once"
 * (docs/system/cloud-automations-claims.md). An automation that also runs in
 * the person's cloud, command or prompt, asks before it fires, and fires at the
 * cloud host's time. Every other automation has no gate and waits for nothing.
 */

export const GATE_ENDED_ERROR = 'This run lasted past its limit, or past a sleep that handed it to your cloud.';

export type GateRun = {
  /** Aborted when the claim on this run has ended: it must not go on. */
  ended: AbortSignal;
  /** It ran to its end. `counted`: a command's last attempt exited 0; a prompt's turn ended normally. */
  done(counted: boolean): void;
};

/** A prompt's run is never safe to run twice, so there is no tick to mention. */
export const PROMPT_GATE_WAITING_ERROR = 'Not run. This Mac cannot reach your cloud, so it cannot tell whether your cloud is running it. Its scheduled runs wait here too until the two can talk.';

export const GATE_WAITING_ERROR = 'Not run. This Mac cannot reach your cloud, so it cannot tell whether your cloud is running it, and this automation is not ticked safe to run twice. Its scheduled runs wait here too until the two can talk.';

/**
 * `run`: fire. `skip`: this occurrence was the cloud's. Neither: not now, ask again later. `waiting`: that is
 * because the cloud did not answer.
 */
export type GateAnswer = { run?: GateRun; skip?: true; waiting?: true };

export type ScheduleGate = {
  /** Whether this automation asks before it fires. */
  gates(id: string): boolean;
  /** When its timer should fire, by this Mac's clock. `own` until the host has said otherwise; NaN: never. */
  dueAt(id: string, own: number): number;
  claim(id: string, opts: { manual: boolean }): Promise<GateAnswer>;
  /** It was last held for want of an answer from the cloud. */
  waiting?(id: string): boolean;
};

let gate: ScheduleGate | null = null;

export function setScheduleGate(next: ScheduleGate | null): void {
  gate = next;
}

/** Whether this process can ask the cloud at all: the desktop app, once its cloud side has started. */
export const gateInstalled = (): boolean => gate !== null;

/** The gate this automation fires through, or null: it runs as any other. */
export function scheduleGate(id: string): ScheduleGate | null {
  return gate?.gates(id) ? gate : null;
}

/** When its timer may fire it: the host's time for one the cloud shares, else its own. NaN: not at all. */
export function gatedDueTime(row: { id: string; nextRunAt?: string | null }): number {
  const own = row.nextRunAt ? new Date(row.nextRunAt).getTime() : Number.NaN;
  return scheduleGate(row.id)?.dueAt(row.id, own) ?? own;
}
