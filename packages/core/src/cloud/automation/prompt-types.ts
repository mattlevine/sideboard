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

/**
 * The host lists this, with `AUTOMATIONS_FEATURE`, once it can run prompt
 * automations. Until a release ships it nothing about them shows or is sent.
 */
export const PROMPT_AUTOMATIONS_FEATURE = 'prompt-automations';

/** How long a prompt run keeps its claim. A command's is 25 minutes. */
export const PROMPT_RUN_LIMIT_MS = 60 * 60_000;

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
  /** The `ScheduledTask` id. */
  id: string;
  name: string;
  /** A clock schedule names its time zone (schedule-zone.ts). */
  when: ScheduleWhen;
  prompt: string;
  attachments: PromptAttachment[];
  /** The chat it continues; null: a new chat each firing. */
  chatId: string | null;
  /** Null: an orchestration chat, with no checkout or shell. */
  project: PromptProject | null;
  /** Without a project only `claude`, whose shell and file tools can be taken away. */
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
  /** A new or changed approval. `paused`: the automation is turned off on the Mac. */
  | { cmd: 'prompt-put'; approval: SignedPromptSpec; paused: boolean }
  | { cmd: 'prompt-pause'; id: string; paused: boolean }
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
}

// ── Records ──

/** The cloud host's, encrypted beside its command automations. */
export interface HostPromptRecord {
  approval: SignedPromptSpec;
  /** The Mac's wish. */
  paused: boolean;
  /** A phone's stop, which only the Mac's own pause takes over. */
  phonePaused?: true;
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
}
