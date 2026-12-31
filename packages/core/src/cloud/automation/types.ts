/**
 * Automations in a person's own cloud: what crosses between the Mac, the cloud
 * host and the machine a run happens in. Types only.
 */
import type { ScheduleWhen } from '../../store/schedule-when.js';

/** The host lists this once it can run automations. Until then nothing shows. */
export const AUTOMATIONS_FEATURE = 'automations';

export type AutomationFileRole = 'source' | 'state';

export interface AutomationFile {
  /** The same absolute path on the Mac and in the cloud. */
  path: string;
  role: AutomationFileRole;
  mtimeMs: number;
  /** base64url */
  bytes: string;
}

/** What a run may ask a vendor for. */
export interface AutomationLimits {
  supabase?: { projects: string[]; settingFields: string[]; maxWindowMinutes: number };
  /**
   * `projects`: project ids. A command automation's metrics query over the whole
   * team covers every project all the same. `allProjects`: every project of the
   * team is approved, which a prompt run needs for such a query.
   */
  vercel?: { teamId: string; projects: string[]; allProjects?: true; maxWindowMinutes: number };
  maxRequestsPerRun: number;
}

/** One request a version makes, without its time window. */
export interface AutomationQuery {
  kind: 'sql' | 'log' | 'metrics' | 'setting';
  project: string;
  text: string;
}

/**
 * The claim shape: all that who-fires-what needs of an automation, a command's
 * or a prompt's (host-automation-lead.ts, mac-beat.ts). An
 * {@link AutomationGrant} is one as it stands; a prompt automation becomes one
 * with `claimedPrompt` (prompt-spec.ts).
 */
export type ClaimedAutomation = {
  id: string;
  when: ScheduleWhen;
  /** Used only when the two sides cannot talk. */
  safeToRunTwice: boolean;
  /** How long one run keeps its claim. Unset: `AUTOMATION_TIMES.runLimitMs`, a command's. */
  runLimitMs?: number;
  /**
   * The cloud leaves it alone unless the Mac says it claims these (`prompts` on
   * its messages): an older app runs it without asking.
   */
  needsMacClaim?: true;
};

/** What the person approves on the Mac. It covers the limits, not the file contents. */
export interface AutomationGrant {
  id: string;
  name: string;
  when: ScheduleWhen;
  /** The Mac chat that receives output. */
  chatId: string;
  /** A program and its arguments, run without a shell. */
  command: string;
  cwd: string;
  /** The Mac home folder, so `~` resolves the same in the cloud. */
  home: string;
  variables: Record<string, string>;
  keyNames: string[];
  timeoutMinutes: number;
  sourceFiles: string[];
  stateFiles: string[];
  limits: AutomationLimits;
  /** The person says it only reads and reports. Used only when the two sides cannot talk. */
  safeToRunTwice: boolean;
}

/** One version of the source files under a grant, with the current state. No key values. */
export interface AutomationBundle {
  grant: AutomationGrant;
  /** Hash of the grant and the source files. */
  version: string;
  files: AutomationFile[];
}

export interface AutomationAttempt {
  /** As `CommandAttemptRecord.status`. */
  status: string;
  /** Stdout and stderr as printed, keys redacted. */
  output: string;
}

export interface AutomationRunResult {
  attempts: AutomationAttempt[];
  /** What the run passed to the `osascript` stand-in. Untrusted. */
  notifications: string[];
  /** Exit 0, a single OK line, and no notification. */
  quiet: boolean;
  /** The last attempt exited 0 and no request was refused. */
  counted: boolean;
  /** Requests the host refused during the run. */
  refused: string[];
  /** The state files after a counted run; null otherwise. */
  state: AutomationFile[] | null;
}

/** One firing: an automation and the time it was due (ms since the epoch). */
export interface AutomationOccurrence {
  id: string;
  due: number;
}
