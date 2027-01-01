/**
 * A run's post to a chat the cloud does not have
 * (docs/system/cloud-automations-prompts.md): it goes to one chat the cloud
 * starts for the automation, in the run's own workspace, with the run's files
 * and the same read-only access, and is used again by every later run.
 */
import { opFingerprint } from '../op-envelope.js';
import type { PromptAutomationSpec } from '../automation/prompt-types.js';
import { PROMPT_RUN_OP, PROMPT_RUN_PRINCIPAL, type PromptRunPayload } from '../workspace/prompt-run-wire.js';
import type { CloudHost } from './cloud-host.js';
import { sayOfRun } from './host-automation-alerts.js';
import { promptStore } from './host-prompt-automation-store.js';
import { poolOf } from './host-takeover.js';

/** The response turn's own run id. */
export const postRunOf = (run: string) => `${run}-post`;

/**
 * Send it, under the same operation id until the workspace says it has it.
 * `wait` is asked between tries, and throws once nothing more may be sent.
 */
async function sendPost(host: CloudHost, spec: PromptAutomationSpec, run: string, workspaceId: string, text: string, wait: () => Promise<void>): Promise<void> {
  const store = promptStore(host);
  const target = spec.uses.postsTo!;
  let chatId = store.responseChat(spec.id);
  let replaced = false;
  for (;;) {
    const payload: PromptRunPayload = {
      run: postRunOf(run),
      chatId,
      title: `${target.title} (cloud)`.slice(0, 200),
      text,
      attachments: [],
      bundle: null,
      // A workspace runs one agent: the target chat's model only where it is that agent's.
      model: target.agent === spec.agent ? target.model : spec.model,
      effort: spec.effort,
      fast: spec.fast,
      planMode: false,
      reset: false,
    };
    const asked = { kind: PROMPT_RUN_OP, target: `workspace:${workspaceId}`, principal: PROMPT_RUN_PRINCIPAL, payload };
    const opId = `pp${replaced ? 'r' : ''}-${run.replace(/^cloud-/, '')}`;
    const op = { opId, ...asked, fp: opFingerprint(asked), createdAt: host.now() };
    const answer = await poolOf(host)!.workspaces.forward(workspaceId, op, { wake: true });
    if (answer.state === 'applied') return;
    if (answer.state === 'refused') {
      const reason = String((answer.outcome as { reason?: unknown } | undefined)?.reason ?? 'your cloud workspace would not take it');
      // Archived from a phone: the next post starts another.
      if (reason !== 'archived' || replaced) throw new Error(reason);
      chatId = store.newResponseChat(spec.id, run);
      replaced = true;
      continue;
    }
    await wait();
  }
}

/** A post nobody waits for, after a restart: the next firing does, so it is not tried for ever. */
const UNWAITED_SEND_MS = 2 * 60_000;

function unanswered(host: CloudHost, spec: PromptAutomationSpec, err: unknown): void {
  const why = err instanceof Error ? err.message : 'it failed';
  sayOfRun(host, spec, { key: `unanswered:${spec.id}`, title: `${spec.name}: its post was not answered`, text: why, daily: true });
}

/**
 * The run's post, answered inside the same firing: `answered` is its turn's end,
 * `halted` rejects when the firing is stopped. One that cannot be is told, and
 * changes nothing of the run.
 */
export async function answerPost(
  host: CloudHost,
  spec: PromptAutomationSpec,
  run: string,
  workspaceId: string,
  text: string,
  turn: { wait: () => Promise<void>; answered: Promise<{ counted: boolean; reason: string | null }>; halted: Promise<never> },
): Promise<void> {
  try {
    const sent = sendPost(host, spec, run, workspaceId, text, turn.wait);
    const end = await Promise.race([sent.then(() => turn.answered), turn.halted]);
    if (!end.counted) throw new Error(end.reason ?? 'the turn failed');
  } catch (err) {
    unanswered(host, spec, err);
  }
}

/** Sent, its turn not waited for: the run is already recorded. */
export async function sendUnwaited(host: CloudHost, spec: PromptAutomationSpec, run: string, workspaceId: string, text: string, retryMs: number): Promise<void> {
  const until = Date.now() + UNWAITED_SEND_MS;
  try {
    await sendPost(host, spec, run, workspaceId, text, async () => {
      await new Promise((resolve) => setTimeout(resolve, retryMs).unref?.());
      if (host.locked || Date.now() >= until) throw new Error('your cloud workspace did not take it');
    });
  } catch (err) {
    unanswered(host, spec, err);
  }
}
