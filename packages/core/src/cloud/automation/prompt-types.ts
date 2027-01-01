/**
 * Prompt automations in a person's own cloud
 * (docs/system/cloud-automations-prompts.md): what the person approves on the
 * Mac, what crosses to the cloud host, and what each side keeps. Types and
 * names only, so the app's renderer and the phone can import it.
 */
import type { ScheduleWhen } from '../../store/schedule-when.js';
import type { Autonomy, ThreadAttachment } from '../../types/thread.js';
import type { ThinkingEffort } from '../../types/thinking-effort.js';
import type { CloudHarnessId } from '../harnesses.js';
import type { SignedSet } from './grant.js';
import type { InventoryAnswers } from './inventory/asks.js';
import type { RunUses } from './run-uses.js';
import type { AutomationFile } from './types.js';

/**
 * The host lists this, with `AUTOMATIONS_FEATURE`, once it can run prompt
 * automations. Until a release ships it nothing about them shows or is sent.
 */
export const PROMPT_AUTOMATIONS_FEATURE = 'prompt-automations';

/** A spec of another version is refused: one from before it says nothing of what a run uses. */
export const PROMPT_SPEC_VERSION = 2;

/** How long a prompt run keeps its claim, at most (`promptRunLimitMs`). A command's is 25 minutes. */
export const PROMPT_RUN_LIMIT_MS = 60 * 60_000;
/** The claim of one that can fire again within that hour. */
export const PROMPT_SHORT_RUN_LIMIT_MS = 15 * 60_000;

/** The message a cloud run gets also has its `[Scheduled: name]` line. */
export const PROMPT_MAX_CHARS = 90_000;
export const PROMPT_NAME_MAX_CHARS = 200;
export const PROMPT_ATTACHMENTS_MAX = 20;
/**
 * The prompt and attachments together, as JSON in UTF-8 (`promptContentBytes`,
 * prompt-spec.ts). One `prompt-run` frame carries both, and a workspace drops a
 * frame over 1 MiB (host-link.ts); the rest is room for the frame around them.
 */
export const PROMPT_CONTENT_BYTES_MAX = 768 * 1024;

/** A staged file, issue or link, without its thumbnail. */
export type PromptAttachment = Pick<ThreadAttachment, 'id' | 'name' | 'kind' | 'content' | 'path'>;

/** The project a cloud run checks out. */
export interface PromptProject {
  /** The project's cloud id, as a create's `projectId`: the host finds its repository and keys. */
  projectId: string;
  /** `owner/name`. */
  repo: string;
  /** The Mac's checkout, so a prompt that names it works; null when it is not under the home folder. */
  path: string | null;
}

/**
 * What the person approves when they switch on "Continue in cloud when the Mac
 * is closed". Everything a cloud run is made from: a change to any of it waits
 * for the person again. Never safe to run twice, so that is not a field.
 */
export interface PromptAutomationSpec {
  v: typeof PROMPT_SPEC_VERSION;
  /** The `ScheduledTask` id. */
  id: string;
  name: string;
  /** A clock schedule names its time zone (schedule-zone.ts). */
  when: ScheduleWhen;
  prompt: string;
  attachments: PromptAttachment[];
  /** The chat it continues; null: a new chat each firing. */
  chatId: string | null;
  /** The checkout it works in; null: none. Either way the run has a shell. */
  project: PromptProject | null;
  /** What it has besides: files, connections, keys, sites (run-uses.ts). */
  uses: RunUses;
  agent: CloudHarnessId;
  model: string | null;
  effort: ThinkingEffort | null;
  fast: boolean | null;
  planMode: boolean | null;
  autonomy: Autonomy | null;
  archiveChat: boolean;
  /** The Mac home folder. */
  home: string;
}

/** The person's approval of one spec for one cloud host. */
export interface SignedPromptSpec {
  spec: PromptAutomationSpec;
  /** The cloud host's identity key. */
  host: string;
  /** The Mac's device key. */
  signer: string;
  at: number;
  sig: string;
}

// ── Mac → host, in `automation-part` messages beside the command uploads ──

export type PromptAutomationCommand =
  /**
   * A new or changed approval, with everything a run needs: its files under a
   * signed set (`promptVersionOf`) and its connections' tokens by their env
   * names. `paused`: the automation is turned off on the Mac.
   */
  | { cmd: 'prompt-put'; approval: SignedPromptSpec; set: SignedSet; files: AutomationFile[]; keys: Record<string, string>; paused: boolean }
  /** A new set of the source files under the same approval. */
  | { cmd: 'prompt-version'; id: string; set: SignedSet; files: AutomationFile[] }
  | { cmd: 'prompt-keys'; id: string; keys: Record<string, string> }
  /** The version on the Mac now, sent or not. */
  | { cmd: 'prompt-seen'; id: string; version: string }
  /** The state after a Mac run that counted, and the cloud's set the Mac wrote: as a command automation's. */
  | { cmd: 'prompt-state'; id: string; files: AutomationFile[]; ago: number }
  | { cmd: 'prompt-took'; id: string; seq: number }
  | { cmd: 'prompt-pause'; id: string; paused: boolean }
  | PromptTrialCommand
  /** `at`: when. No approval from before it is taken again. */
  | { cmd: 'prompt-remove'; id: string; at: number };

/** One prompt automation as the host has it: in `automation-rows` as `prompts`, and the reply to a command. */
export interface HostPromptRow {
  id: string;
  specHash: string;
  /** When the held approval was made. */
  approvedAt: number;
  paused: boolean;
  /** It can run. */
  ready: boolean;
  /** Why not, in words for the person. */
  missing: string[];
  /** When the newest set of files taken was signed (0: none), and as a command automation's row. */
  setAt: number;
  version: string | null;
  macVersion: string | null;
  cloudState?: number | null;
  /**
   * The newest trial run it made (null: none). Missing altogether: this host
   * makes no trial runs, so the Mac leaves the automation paused.
   */
  trial?: PromptTrial | null;
}

// ── The trial run an approval needs before it arms ──

/**
 * One run of the approved prompt that posts nothing and keeps no state, to show
 * the cloud can do the job before a schedule depends on it.
 */
export interface PromptTrial {
  /** The approval it tried: a result for another one says nothing of this one. */
  specHash: string;
  approvedAt: number;
  state: 'running' | 'passed' | 'failed';
  at: number;
  /** Whether it went through what happens when the job finds something, on made-up data. */
  found: 'exercised' | 'not-exercised';
  /**
   * Why it failed, or why the found path was not tried, in words for the person.
   * On one that passed, also what it noticed (a file it did not find).
   */
  why: string | null;
  /** What the host saw of it, once it ended. */
  report?: PromptTrialReport;
}

export interface PromptTrialReport {
  /** What a trial did with the approved command, which it runs for real; null where none was run. */
  command: string | null;
  /** Requests the host or the machine's network refused, as `what: why`. */
  refused: string[];
  /** Paths under the Mac's home that were asked for and are not there. Untrusted. */
  missing: string[];
  /** Database queries, each by project and text: approved, sent, answered; and how many refusals of a query there were. */
  queries: { approved: number; attempted: number; answered: number; refused: number };
}

/** Asks for that run. The Mac sends it only to a host whose rows carry `trial`. */
export type PromptTrialCommand = { cmd: 'prompt-trial'; id: string; specHash: string; approvedAt: number };

/** A trial's run id starts with this, and so its chat's with `auto_` and this: it is no run of the automation. */
export const PROMPT_TRIAL_RUN_PREFIX = 'trial-';
export const isTrialChat = (chatId: string): boolean => chatId.startsWith(`auto_${PROMPT_TRIAL_RUN_PREFIX}`);

// ── Records ──

/** The cloud host's, encrypted beside its command automations. */
export interface HostPromptRecord {
  approval: SignedPromptSpec;
  /** The Mac's wish. */
  paused: boolean;
  /** A phone's stop, which only the Mac's own pause takes over. */
  phonePaused?: true;
}

/** What an inventory was taken from (inventory/take-inventory.ts). */
export interface InventorySeen {
  /** Path → what was there, for every file looked at. */
  stamps: Record<string, string | null>;
  /** What the job's words and code reach, whether or not it was listed. */
  reach: string[];
  /** The prompt, schedule and project it was taken for. */
  basis: string;
  /**
   * What `reach` was worked out from. Past runs age out, so a later check reads
   * these again whether or not one still names them.
   */
  analyzed: { cwd: string; read: string[]; runs: string[]; instructions: string[] };
}

/**
 * This Mac's, one per switched-on prompt automation, in a file of its own beside
 * `automation-cloud.json`. The file is only a record: nothing is sent unless the
 * app's seal matches the approval (`cloudApprovalSealMatches`) and the signature
 * verifies, so an edit to the file sends nothing more.
 */
export interface PromptCloudRecord {
  id: string;
  approval: SignedPromptSpec | null;
  /** When the last approval was signed. Kept through a stop, so what follows is signed later (0: never). */
  signedAt: number;
  /** The desktop app's mark on `approval`. */
  seal: string;
  /** Switched off, and the host's copy not yet deleted. */
  removed: boolean;
  /** The spec the host last said it can run: what this Mac asks the host for before firing. */
  hostSpec?: PromptAutomationSpec | null;
  /**
   * What the inventory saw when this was approved, so an edit that only changes
   * a file's contents is told from one that reaches further.
   */
  seen?: InventorySeen;
  /** What the person answered, to take the inventory again the same way. */
  answers?: InventoryAnswers;
}
