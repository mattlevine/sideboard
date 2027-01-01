/**
 * One firing of a prompt automation between the cloud host and the workspace it
 * runs in (docs/system/cloud-automations-prompts.md). The host forwards a
 * {@link PROMPT_RUN_OP} operation; the workspace says how that turn ended on the
 * turn's own journaled event.
 */
import type { ThinkingEffort } from '../../types/thinking-effort.js';
import type { PromptAttachment } from '../automation/prompt-types.js';

/** The operation's kind. Target `workspace:<id>`, receipt and retries as any other. */
export const PROMPT_RUN_OP = 'prompt-run';
/**
 * The operation's principal. No device can send it: the host takes a device's
 * operation only under that device's own id.
 */
export const PROMPT_RUN_PRINCIPAL = 'host:prompt-automation';

export type PromptRunPayload = {
  /** The claim's run id: one firing, however often the operation is sent. */
  run: string;
  /** A new chat of the host's choosing, or the one the automation continues. */
  chatId: string;
  title: string;
  /** With its `[Scheduled: name]` line. */
  text: string;
  attachments: PromptAttachment[];
  /** `runDigest` of the bundle sent for this run (run-folder-wire.ts); null: none was. */
  bundle: string | null;
  model: string | null;
  effort: ThinkingEffort | null;
  fast: boolean | null;
  planMode: boolean | null;
  /** Stash what is there and go back to the default branch first. Never for a chat it continues. */
  reset: boolean;
  /** The title of the chat the run posts to: it has `send_to_chat` for it. Unset: it posts nowhere. */
  postsTo?: string;
  /** A trial run: it acts for nobody (host-prompt-automation-trial.ts). */
  trial?: boolean;
};

/** The chats a cloud starts for runs that post to one it does not have. A Mac brings these home as they grow. */
export const RESPONSE_CHAT_PREFIX = 'resp_';

/** What one run posts, over all its calls. It goes back with the run's return, never the journal. */
export const RUN_POST_MAX_CHARS = 20_000;

/**
 * A run with nothing to say: its turn ended well, it showed nothing, and its
 * reply is only that nothing was found. The one rule for which run chats come
 * home quietly and which runs push nothing for their reply.
 */
export const quietRun = (run: { done: boolean; shown: boolean; reply: string | undefined }): boolean =>
  run.done && !run.shown && run.reply !== undefined && /^\s*ok[.!]?\s*$/i.test(run.reply);

export type RunLoud = 'words' | 'none';

/** Added to the body of the `turn` event that ends a run's turn. */
export type PromptRunEnd = {
  run: string;
  /**
   * Set where the turn's end is something to tell (`quietRun`): `words`, it
   * wrote something other than that nothing was found, or presented something;
   * `none`, it ended well and wrote nothing. Absent: nothing to tell.
   */
  loud?: RunLoud;
  /** `automation_cannot_run`: why the run could not do its work. It does not count. */
  cannot?: string;
  /** Set for a trial run, and only by a workspace that ran it as one. */
  trial?: PromptRunTrial;
};

export type PromptRunTrial = {
  /** `automation_trial_found`: it went through what the job does on a finding, with a made-up one. */
  tried?: boolean;
  /** Why it did not, in the model's words. */
  why?: string;
  /** It tried to ask the person something, which nobody was asked. */
  asked?: true;
};

export const CANNOT_RUN_MAX_CHARS = 500;

/** How a run ended, from its turn's event. Null: not the end of a run's turn. */
export function promptRunEndOf(body: Record<string, unknown>): { run: string; counted: boolean; reason: string | null } | null {
  const run = (body.promptRun as PromptRunEnd | undefined)?.run;
  const state = body.state;
  if (typeof run !== 'string' || !run || typeof state !== 'string' || state === 'running' || state === 'stopping') return null;
  const said = (body.promptRun as PromptRunEnd).cannot;
  const cannot = typeof said === 'string' && said ? said.slice(0, CANNOT_RUN_MAX_CHARS) : null;
  const counted = state === 'done' && !cannot;
  return { run, counted, reason: counted ? null : (cannot ?? `the turn ended ${state.slice(0, 40)}`) };
}
