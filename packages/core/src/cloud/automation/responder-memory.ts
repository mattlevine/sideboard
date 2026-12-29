/**
 * What the responder must remember between runs: output already judged, and the model
 * calls made today. The host keeps one per responder config and stores its state.
 */
import { createHash } from 'node:crypto';
import type { AutomationRunResult } from './types.js';
import type { ResponderActionRecord, ResponderConfig, ResponderReport } from './responder-types.js';

export type ResponderFailure =
  /** No model key, or the API refused it. */
  | 'key'
  /** The day's model calls are used up. */
  | 'cap'
  /** The model call failed or gave no usable report. */
  | 'model'
  /** The model declined to answer. */
  | 'declined'
  /** The run of turns or tokens ran out. */
  | 'limit'
  /** The model did not answer in time. */
  | 'time'
  /** A restart or a stop cut the response off after it had acted. */
  | 'cut'
  /** The configured tool names cannot be offered to a model. */
  | 'config'
  /** The person turned it off, paused or deleted the automation, or locked the cloud. */
  | 'stopped';

export type JudgedOutput =
  | { kind: 'report'; report: ResponderReport }
  /** `actions` is what was already done before it failed. */
  | { kind: 'no-response'; reason: ResponderFailure; detail: string; actions: ResponderActionRecord[] };

export interface Remembered {
  judged: JudgedOutput;
  /** A failure worth another try: how many so far, and not before when. Absent: never again. */
  retry?: { failures: number; at: number };
}

export interface ResponderMemory {
  recall(hash: string): Promise<Remembered | null>;
  remember(hash: string, judged: JudgedOutput, retry?: Remembered['retry']): Promise<void>;
  /** Counts one model call against the day `at` falls on (UTC); false when `max` are used. */
  takeCall(max: number, at: number): Promise<boolean>;
  /** Gives back a call taken at `at` that never reached a model: the API refused the key. */
  returnCall(at: number): Promise<void>;
}

/** Plain JSON. It holds findings, so the host stores it as it stores alerts. */
export interface ResponderMemoryState {
  day: string;
  calls: number;
  judged: ({ hash: string } & Remembered)[];
}

const KEPT = 200;

/** `state` with what happened to one output, in place of anything said of it before. */
export function remembered(
  state: ResponderMemoryState | null,
  hash: string,
  judged: JudgedOutput,
  retry?: Remembered['retry'],
): ResponderMemoryState {
  const held = state ?? { day: '', calls: 0, judged: [] };
  const entry = structuredClone({ hash, judged, retry });
  return { ...held, judged: [...held.judged.filter((j) => j.hash !== hash), entry].slice(-KEPT) };
}

export function createResponderMemory(
  initial: ResponderMemoryState | null = null,
  save: (state: ResponderMemoryState) => void | Promise<void> = () => {},
): ResponderMemory {
  const state: ResponderMemoryState = initial ? structuredClone(initial) : { day: '', calls: 0, judged: [] };
  return {
    async recall(hash) {
      const found = state.judged.find((j) => j.hash === hash);
      return found ? structuredClone({ judged: found.judged, retry: found.retry }) : null;
    },
    async remember(hash, judged, retry) {
      state.judged = remembered(state, hash, judged, retry).judged;
      await save(structuredClone(state));
    },
    async takeCall(max, at) {
      const day = new Date(at).toISOString().slice(0, 10);
      if (state.day !== day) {
        state.day = day;
        state.calls = 0;
      }
      if (state.calls >= max) return false;
      state.calls += 1;
      // Stored before the call, so a restart cannot hand the day's calls out again.
      await save(structuredClone(state));
      return true;
    },
    async returnCall(at) {
      if (state.day !== new Date(at).toISOString().slice(0, 10) || state.calls === 0) return;
      state.calls -= 1;
      await save(structuredClone(state));
    },
  };
}

/** Same output under the same config. A changed action, lookup or model judges it again. */
export function outputHash(run: AutomationRunResult, config: ResponderConfig): string {
  const { model, mode, actions, lookups, protected: never } = config;
  return createHash('sha256')
    .update(
      JSON.stringify([
        run.attempts.map((a) => [a.status, a.output]),
        run.notifications,
        run.refused,
        run.counted,
        [model, mode, actions, lookups, never],
      ]),
    )
    .digest('hex');
}
