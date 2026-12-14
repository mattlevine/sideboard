import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { fleetOwnerOf, orchestratorDisplayName } from '../orchestrator/fleet.js';
import { buildOrgTree, flattenOrgTree } from '../orchestrator/org-tree.js';
import { formatOrchestratorPlanAnswers, latestPendingPlanQuestions } from '../plan/ask-user.js';
import { orchestratorsAnswerAsks } from '../store/app-settings.js';
import { readThread, updateThread, withThreadLock } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import { mcpJson } from './issue-list.js';

/**
 * `answer_ask`: an orchestrator answers a plain ask_user question from one of
 * its own workers (Next 5, slice 4). The answer goes the same way as the
 * person's Needs you answer — the formatted "Answers to your questions" reply,
 * sent to the worker's chat, which clears its Needs you row — but never
 * through the person's send path. Plan approval and questions a worker marks
 * forPerson stay with the person. Off unless the person turns on Settings → Agents → "Orchestrators
 * answer their workers' questions".
 */

export type AnswerAskDeps = {
  getThread: (ref: string) => Thread | null | undefined;
  getThreads: (includeArchived: boolean) => Thread[];
  /** The calling orchestration chat's id; undefined when this MCP child serves none. */
  callerId: string | undefined;
  enabled?: () => boolean;
  /** `attachments: []` keeps files the person staged in the worker's composer out of the answer. */
  send: (threadId: string, prompt: string, opts: { attachments: [] }) => Promise<unknown>;
  /** Claim a waiting question for one answer; false when another answer already claimed it. */
  claim?: (threadId: string, signature: string) => Promise<boolean>;
  /** Undo a claim when the send failed. */
  release?: (threadId: string, signature: string) => Promise<void>;
};

export type AnswerAskResult =
  | { ok: true; chatId: string; title: string; answered: number }
  | { ok: false; error: string };

const refuse = (error: string): AnswerAskResult => ({ ok: false, error });

/**
 * Mark the question set answered on the worker's record (the field a skip
 * uses), under the cross-process thread lock. The ask stays pending until the
 * worker's next turn starts, so without this a second answer_ask would queue a
 * second reply. It also takes the question off Needs you at once; the next
 * turn start clears the mark.
 */
export async function claimAskedQuestion(threadId: string, signature: string): Promise<boolean> {
  return withThreadLock(threadId, async () => {
    if (readThread(threadId)?.dismissedQuestionSignature === signature) return false;
    updateThread(threadId, { dismissedQuestionSignature: signature });
    return true;
  });
}

export async function releaseAskedQuestion(threadId: string, signature: string): Promise<void> {
  await withThreadLock(threadId, async () => {
    if (readThread(threadId)?.dismissedQuestionSignature === signature) {
      updateThread(threadId, { dismissedQuestionSignature: null });
    }
  });
}

const ALREADY_ANSWERED = 'That question was already answered (or the person skipped it). Nothing is waiting.';

/**
 * The orchestrator that owns `chatId` directly (it created the chat or took
 * over its checkout). A sub-orchestrator's workers belong to that
 * sub-orchestrator, so its parent does not own them. Null when unowned.
 */
export function directOwner(threads: readonly Thread[], chatId: string) {
  const owner = fleetOwnerOf(flattenOrgTree(buildOrgTree(threads)), chatId);
  // fleetOwnerOf also matches an orchestrator chat itself; that is not a worker.
  return owner && !owner.chainIds.includes(chatId) ? owner : null;
}

export async function runAnswerAsk(
  input: { ref: string; answers: readonly string[] },
  deps: AnswerAskDeps,
): Promise<AnswerAskResult> {
  const enabled = deps.enabled ?? (() => orchestratorsAnswerAsks());
  if (!enabled()) {
    return refuse(
      "The person has not turned on \"Orchestrators answer their workers' questions\" (Settings → Agents). Leave the question for them on Needs you.",
    );
  }
  const callerId = deps.callerId?.trim();
  if (!callerId) return refuse('Only an orchestration chat answers its workers.');
  const target = deps.getThread(input.ref.trim());
  if (!target) return refuse(`No chat ${input.ref}.`);
  const owner = directOwner(deps.getThreads(true), target.id);
  if (!owner || !owner.chainIds.includes(callerId)) {
    return refuse(
      owner
        ? `That chat is a worker of ${orchestratorDisplayName(owner)}, not yours. Only its own orchestrator or the person answers it.`
        : 'That chat is not one of your workers. Only the person answers it.',
    );
  }
  const block = target.agentBlock;
  if (block?.source === 'plan') {
    return refuse('That chat is waiting on plan approval (present_plan). Only the person approves a plan.');
  }
  if (block && block.source !== 'ask_user') {
    return refuse('That chat is waiting on something other than a plain question (a form, an artifact, or a permission). Leave it for the person.');
  }
  const signature = block?.questionSignature?.trim();
  if (signature && target.dismissedQuestionSignature === signature) return refuse(ALREADY_ANSWERED);
  const pending = latestPendingPlanQuestions({
    messages: target.messages,
    agentBlock: block,
    dismissedQuestionSignature: target.dismissedQuestionSignature,
    status: target.status,
  });
  if (!pending) return refuse('That chat has no question waiting.');
  if (pending.questions.some((q) => q.forPerson)) {
    return refuse('The worker marked this question for the person (forPerson). Leave it for them on Needs you.');
  }
  const count = pending.questions.length;
  if (input.answers.length !== count || input.answers.some((a) => !a.trim())) {
    const asked = pending.questions.map((q, i) => `${i + 1}. ${q.question} [${q.options.map((o) => o.label).join(' | ')}]`);
    return refuse(`Give exactly ${count} non-empty answer${count === 1 ? '' : 's'}, one per question, in order:\n${asked.join('\n')}`);
  }
  const text = formatOrchestratorPlanAnswers(pending.questions, input.answers, orchestratorDisplayName(owner));
  const claim = deps.claim ?? claimAskedQuestion;
  if (!(await claim(target.id, pending.signature))) return refuse(ALREADY_ANSWERED);
  try {
    await deps.send(target.id, text, { attachments: [] });
  } catch (err) {
    await (deps.release ?? releaseAskedQuestion)(target.id, pending.signature).catch(() => undefined);
    throw err;
  }
  return { ok: true, chatId: target.id, title: target.title, answered: count };
}

type OrchLike = {
  getThread: (ref: string) => Thread | null;
  getThreads: (includeArchived?: boolean) => Thread[];
  send: (id: string, prompt: string, opts: { followUp: 'join'; attachments: [] }) => Promise<unknown>;
};

/**
 * Orchestration profile only, and only while the Settings switch is on (the
 * call checks it again, so turning it off mid-session refuses).
 */
export function registerAnswerAskTool(server: McpServer, orch: OrchLike, callerId: () => string | undefined): void {
  if (!orchestratorsAnswerAsks()) return;
  server.tool(
    'answer_ask',
    "Answer your own worker's waiting ask_user. Plan approval and forPerson asks stay with the person.",
    {
      ref: z.string().describe('Worker chat id.'),
      answers: z.array(z.string()).describe('One per question, in order: an option label or your words.'),
    },
    async ({ ref, answers }) => {
      const out = await runAnswerAsk(
        { ref, answers },
        {
          getThread: (id) => orch.getThread(id),
          getThreads: (includeArchived) => orch.getThreads(includeArchived),
          callerId: callerId(),
          send: (id, prompt, opts) => orch.send(id, prompt, { followUp: 'join', attachments: opts.attachments }),
        },
      );
      return mcpJson(out, !out.ok);
    },
  );
}
