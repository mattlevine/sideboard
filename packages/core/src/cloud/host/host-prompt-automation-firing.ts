/**
 * What one firing of a prompt automation holds while it goes, and the ids it
 * goes by (host-prompt-automation-run.ts).
 */
import type { End } from './host-prompt-automation-report.js';
import type { PromptRunNote } from './host-prompt-automation-store.js';
import type { TrialRun } from './host-prompt-automation-trial.js';

/** The chat a run's firing talks in, new each time. */
export const chatOf = (run: string) => `auto_${run.replace(/^cloud-/, '')}`;

/** The operation's id, the same however often it is sent. */
export const opOf = (run: string) => `pr-${run.replace(/^cloud-/, '')}`;

export type Active = {
  run: string;
  deadline: number;
  workspaceId: string | null;
  /** The workspace has the operation: its machine going now ends the run. */
  sent: boolean;
  /** The turn has ended: the time limit no longer says anything of it. */
  done: boolean;
  /** The answer to the run's post, while it is waited for: the time limit is its limit too. */
  post: { run: string; settle: (end: End) => void } | null;
  /** When the machine was last found unheard. */
  awayAt: number | null;
  /** What was sent, held here too: the claims may record the run, and drop the stored one, first. */
  note: PromptRunNote | null;
  /** The firing is over: nothing of it is sent again. */
  over: boolean;
  /** Why it was stopped from outside; null while it goes. */
  halted: string | null;
  /** The machine is busy with something this firing did not start: it is left alone. */
  leave: boolean;
  /** Set for a trial run. */
  trial?: TrialRun | undefined;
  fail: (why: Error) => void;
  settle: (end: End) => void;
};
