/**
 * The owner Mac's side of "each firing happens once"
 * (docs/system/cloud-automations-claims.md). A command automation that also
 * runs in the person's cloud asks before it fires, and fires at the cloud
 * host's time. Every other automation has no gate and waits for nothing.
 */

export const GATE_ENDED_ERROR = 'This run lasted past its limit, or past a sleep that handed it to your cloud.';

export type GateRun = {
  /** Aborted when the claim on this run has ended: it must not go on. */
  ended: AbortSignal;
  /** It ran to its end. `counted`: the last attempt exited 0. */
  done(counted: boolean): void;
};

/** `run`: fire. `skip`: this occurrence was the cloud's. Neither: not now, ask again later. */
export type GateAnswer = { run?: GateRun; skip?: true };

export type ScheduleGate = {
  /** Whether this automation asks before it fires. */
  gates(id: string): boolean;
  /** When its timer should fire, by this Mac's clock. `own` until the host has said otherwise; NaN: never. */
  dueAt(id: string, own: number): number;
  claim(id: string, opts: { manual: boolean }): Promise<GateAnswer>;
};

let gate: ScheduleGate | null = null;

export function setScheduleGate(next: ScheduleGate | null): void {
  gate = next;
}

/** The gate this automation fires through, or null: it runs as any other. */
export function scheduleGate(id: string): ScheduleGate | null {
  return gate?.gates(id) ? gate : null;
}
