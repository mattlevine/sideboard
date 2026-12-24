/**
 * `checking`: a check is running. `met`: the PR does what the brief says done means.
 * `sent_back`: not met, and the misses went to the worker as a turn. `limit`: not met
 * after the last send-back, left for the person. `error`: the check could not run.
 */
export type CompletionCheckStatus = 'checking' | 'met' | 'sent_back' | 'limit' | 'error';

/** One PR's completion check against `.context/brief.md`. */
export interface CompletionCheck {
  prUrl: string;
  /** The chat the misses go back to. */
  workerThreadId: string;
  status: CompletionCheckStatus;
  /** What the last verdict found missing. Empty when met. */
  misses: string[];
  /** Items the checker could not verify from the diff or captures. Never a miss. */
  unchecked?: string[];
  /** Checks that returned a verdict. */
  attempts: number;
  /** Turns sent back to the worker for this PR. */
  sendBacks: number;
  /** Most send-backs this PR gets (COMPLETION_SEND_BACK_LIMIT when it was checked). */
  sendBackLimit: number;
  /** Agent label that ran the check (`Codex`). */
  checker?: string | null;
  /** What the check judged against: the brief's Done-when, or its goal when it has none. */
  criteria?: 'done-when' | 'goal' | null;
  error?: string | null;
  /** When the current status was set (ISO). */
  at: string;
  /** When the person answered a `limit` (ISO): a turn to the worker, or a Needs you action. Ends its row. */
  answeredAt?: string | null;
  /** The Needs you action they took. Absent when they replied with a turn of their own. */
  answer?: 'accepted' | 'sent_back' | null;
  /** When the last send-back went to the worker (ISO). */
  sentAt?: string | null;
  /** First line of that send-back turn: the worker's turn that starts with it re-checks. */
  sentLead?: string | null;
}
