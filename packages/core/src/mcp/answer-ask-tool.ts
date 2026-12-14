import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { buildOrgTree, findOrgNode, flattenOrgTree } from '../orchestrator/org-tree.js';
import { formatLeadPlanAnswers, latestPendingPlanQuestions, type PlanQuestion } from '../plan/ask-user.js';
import { leadAnswersWorkerAsks } from '../store/lead-agent.js';
import { callerIsLeadAgent } from './lead-memory-tool.js';
import { OUTBOUND_DRAFT_ASKS, outboundDraftAskKind } from '../store/outbound-autonomy.js';
import type { Thread } from '../types/thread.js';
import { mcpJson } from './issue-list.js';

/**
 * `answer_ask`: the Lead answers a plain ask_user question from a workspace
 * under it (Next 5, slice 4). The answer goes through the same path as the
 * person's Needs you answer — the formatted "Answers to your questions" reply,
 * sent to the worker's chat, which clears its Needs you row — but never
 * through the person's send path, so it records no merge grant and approves
 * no draft. Off unless the person turns on the Lead page switch.
 */

export type AnswerAskDeps = {
  getThread: (ref: string) => Thread | null | undefined;
  getThreads: (includeArchived: boolean) => Thread[];
  /** The Lead's own chat id, or undefined when this MCP child serves no orchestrator. */
  callerId: string | undefined;
  /** The Lead check, injected so tests do not need a lead record on disk. */
  isLead: (callerId: string | undefined) => boolean;
  enabled?: () => boolean;
  send: (threadId: string, prompt: string) => Promise<unknown>;
};

export type AnswerAskResult =
  | { ok: true; chatId: string; title: string; answered: number }
  | { ok: false; error: string };

const refuse = (error: string): AnswerAskResult => ({ ok: false, error });

const DRAFT_HEADERS = new Map(
  Object.entries(OUTBOUND_DRAFT_ASKS).map(([kind, ask]) => [ask.header.toLowerCase(), kind] as const),
);

/** The draft kind the autonomy dial reserves for the person, when any question in the set is one. */
function reservedDraftKind(questions: PlanQuestion[]): string | null {
  const exact = outboundDraftAskKind(questions);
  if (exact) return exact;
  for (const q of questions) {
    const kind = DRAFT_HEADERS.get((q.header ?? '').trim().toLowerCase());
    if (kind) return kind;
  }
  return null;
}

/** True when `chatId` is a workspace chat owned by the caller or by one of its sub-orchestrators. */
export function workspaceUnderCaller(threads: readonly Thread[], callerId: string, chatId: string): boolean {
  const roots = buildOrgTree(threads);
  const caller = findOrgNode(roots, callerId);
  if (!caller) return false;
  return flattenOrgTree([caller]).some((node) => node.workspaces.some((ws) => ws.chatIds.includes(chatId)));
}

export async function runAnswerAsk(
  input: { ref: string; answers: readonly string[] },
  deps: AnswerAskDeps,
): Promise<AnswerAskResult> {
  const enabled = deps.enabled ?? leadAnswersWorkerAsks;
  if (!deps.isLead(deps.callerId)) return refuse('Only the Lead answers its workers. Leave the question for the person.');
  if (!enabled()) {
    return refuse(
      "The person has not turned on \"Lead answers its workers' questions\" on the Lead page. Leave the question for them on Needs you.",
    );
  }
  const target = deps.getThread(input.ref.trim());
  if (!target) return refuse(`No chat ${input.ref}.`);
  if (!workspaceUnderCaller(deps.getThreads(true), deps.callerId!, target.id)) {
    return refuse('That chat is not a workspace under you or your sub-orchestrators. Only the person answers it.');
  }
  const block = target.agentBlock;
  if (block?.source === 'plan') {
    return refuse('That chat is waiting on plan approval (present_plan). Only the person approves a plan.');
  }
  if (block && block.source !== 'ask_user') {
    return refuse('That chat is waiting on something other than a plain question (a form, an artifact, or a permission). Leave it for the person.');
  }
  const pending = latestPendingPlanQuestions({
    messages: target.messages,
    agentBlock: block,
    dismissedQuestionSignature: target.dismissedQuestionSignature,
    status: target.status,
  });
  if (!pending) return refuse('That chat has no question waiting.');
  const draft = reservedDraftKind(pending.questions);
  if (draft) {
    const label = OUTBOUND_DRAFT_ASKS[draft as keyof typeof OUTBOUND_DRAFT_ASKS].label;
    return refuse(
      `That is a ${label} draft. The project's autonomy dial reserves ${label} approvals for the person, so it stays on Needs you for them.`,
    );
  }
  const count = pending.questions.length;
  if (input.answers.length !== count || input.answers.some((a) => !a.trim())) {
    const asked = pending.questions.map((q, i) => `${i + 1}. ${q.question} [${q.options.map((o) => o.label).join(' | ')}]`);
    return refuse(`Give exactly ${count} non-empty answer${count === 1 ? '' : 's'}, one per question, in order:\n${asked.join('\n')}`);
  }
  await deps.send(target.id, formatLeadPlanAnswers(pending.questions, input.answers));
  return { ok: true, chatId: target.id, title: target.title, answered: count };
}

/** Registered only on the Lead's own MCP child while its switch is on; the call checks both again. */
export function registerAnswerAskTool(server: McpServer, deps: AnswerAskDeps): void {
  server.tool(
    'answer_ask',
    "Answer a workspace's waiting ask_user for the person; only workspaces under you. Drafts (merge, post, image, comment), plans, and forms stay with the person.",
    {
      ref: z.string().describe('Worker chat id.'),
      answers: z.array(z.string()).describe('One per question, in order: an option label or your own words.'),
    },
    async ({ ref, answers }) => {
      const out = await runAnswerAsk({ ref, answers }, deps);
      return mcpJson(out, !out.ok);
    },
  );
}

type LeadOrch = {
  getThread: (ref: string) => Thread | null;
  getThreads: (includeArchived?: boolean) => Thread[];
  send: (id: string, prompt: string, opts: { followUp: 'join' }) => Promise<unknown>;
};

/** Only the Lead's own MCP child gets answer_ask, and only while the person's Lead page switch is on. */
export function registerLeadAnswerAsk(server: McpServer, orch: LeadOrch, callerId: () => string | undefined): void {
  if (!callerIsLeadAgent(callerId()) || !leadAnswersWorkerAsks()) return;
  registerAnswerAskTool(server, {
    getThread: (id) => orch.getThread(id),
    getThreads: (includeArchived) => orch.getThreads(includeArchived),
    get callerId() {
      return callerId();
    },
    isLead: callerIsLeadAgent,
    send: (id, prompt) => orch.send(id, prompt, { followUp: 'join' }),
  });
}
