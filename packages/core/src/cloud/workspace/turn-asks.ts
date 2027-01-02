import { claudePermissionResult } from '../../agents/claude-permission.js';
import { mcpServerIdForPermission } from '../../agents/claude-mcp.js';
import { describeToolPermission, sessionGrantNote, sessionPermissionUpdates } from '../../agents/tool-permission.js';
import { parsePlanQuestionsInput } from '../../plan/ask-user.js';
import { maskTokens } from '../github/credentials.js';
import { cutText, TURN_ASK_LIMITS as L, type TurnAsk, type TurnAskQuestion } from '../turn-ask.js';
import type { AskDesk, AskOutcome } from './ask-desk.js';
import type { CanUseTool, CanUseToolReply } from './claude-control.js';

/**
 * What a cloud turn's tools ask the person, and what each outcome tells the
 * agent (docs/system/self-hosted-cloud.md §26.1, F2). The permission decision
 * is the Mac's own (`claudePermissionResult`); only the prompt is different.
 */

export type TurnAskContext = {
  desk: Pick<AskDesk, 'ask'>;
  chatId: string;
  /** The chat's mode now, and the mode it goes back to when a plan is approved. */
  mode(): string;
  buildMode: string;
  /** Whether a plan was approved in this launch: Claude's own "exit plan mode" then asks nothing more. */
  planApproved(): boolean;
};

const STOP_AND_WAIT = 'Stop now and end your turn with a short note saying what you asked.';
const NOT_YET = `The person has not answered yet. ${STOP_AND_WAIT} Their answer arrives as their next message.`;
const MESSAGE_INSTEAD = 'The person sent a message instead of answering. It is not an answer. End your turn; their message comes next.';
const WITHDRAWN = 'The question was taken back without an answer. Do not act as if it was answered.';

const unanswered = (outcome: AskOutcome) => (outcome.kind === 'unavailable' ? outcome.message : outcome.kind === 'held' ? NOT_YET : outcome.kind === 'message' ? MESSAGE_INSTEAD : WITHDRAWN);

const clean = (text: string, max: number) => cutText(maskTokens(text), max).text;

/** The questions as every device will show them, or null when there are none to show. */
export function questionAsk(input: unknown): Extract<TurnAsk, { kind: 'question' }> | null {
  const questions = parsePlanQuestionsInput(input)
    .slice(0, L.questions)
    .map((q): TurnAskQuestion => ({
      question: clean(q.question, L.question),
      ...(q.header ? { header: clean(q.header, L.header) } : {}),
      ...(q.multiSelect ? { multiSelect: true } : {}),
      options: q.options.slice(0, L.options).map((o) => ({ label: clean(o.label, L.label), ...(o.description ? { description: clean(o.description, L.description) } : {}) })),
    }));
  return questions.length > 0 ? { kind: 'question', questions, other: true } : null;
}

export type Answered = { ok: true; values: string[] } | { ok: false; message: string };

export async function askQuestions(ctx: TurnAskContext, content: Extract<TurnAsk, { kind: 'question' }>, signal?: AbortSignal): Promise<Answered> {
  const outcome = await ctx.desk.ask(ctx.chatId, content, { closes: 'answer', signal });
  if (outcome.kind !== 'answered') return { ok: false, message: unanswered(outcome) };
  const { decision, values, note } = outcome.answer;
  if (decision === 'allow') return { ok: true, values: values ?? [] };
  return { ok: false, message: `The person dismissed the question.${note ? ` They wrote: ${note}` : ''} Do not ask it again.` };
}

export async function askPlan(ctx: TurnAskContext, plan: string, signal?: AbortSignal): Promise<{ approved: boolean; message: string }> {
  const { text, cut } = cutText(maskTokens(plan), L.plan);
  const outcome = await ctx.desk.ask(ctx.chatId, { kind: 'plan', plan: text, cut }, { closes: 'answer', signal });
  if (outcome.kind !== 'answered') return { approved: false, message: unanswered(outcome) };
  if (outcome.answer.decision === 'allow') return { approved: true, message: 'The person approved the plan.' };
  return { approved: false, message: `The person wants to keep planning.${outcome.answer.note ? ` They wrote: ${outcome.answer.note}` : ''} Revise the plan and present it again.` };
}

/** What a permission prompt shows: the command or the call, with tokens masked and a cut said plainly. */
export function permissionAsk(ask: { toolName: string; input: Record<string, unknown>; blockedPath?: string | undefined; title?: string | undefined; description?: string | undefined; displayName?: string | undefined; suppressAlwaysAllow?: boolean | undefined }): Extract<TurnAsk, { kind: 'permission' }> {
  const described = describeToolPermission({ threadId: '-', ...ask });
  const command = typeof ask.input.command === 'string' ? ask.input.command : null;
  const body = command ?? JSON.stringify(ask.input, null, 1);
  const whole = [described.detail, body, sessionGrantNote(described.path)].filter(Boolean).join('\n');
  const detail = cutText(maskTokens(whole), L.detail);
  return {
    kind: 'permission',
    tool: ask.toolName.slice(0, L.tool),
    title: clean(described.title, L.title),
    detail: detail.text,
    cut: detail.cut,
    session: Boolean(mcpServerIdForPermission(ask.toolName)) || !ask.suppressAlwaysAllow,
  };
}

/** One `canUseTool` request of a cloud Claude turn, answered as the Mac would, with the person asked here. */
export async function cloudCanUseTool(ctx: TurnAskContext, request: CanUseTool, signal: AbortSignal): Promise<CanUseToolReply> {
  const allow = (updatedPermissions?: unknown[]): CanUseToolReply => ({ behavior: 'allow', updatedInput: request.input, ...(updatedPermissions?.length ? { updatedPermissions } : {}) });
  const deny = (message: string): CanUseToolReply => ({ behavior: 'deny', message });

  // Claude's own question tool: the answers go back in its input.
  if (request.toolName === 'AskUserQuestion') {
    const content = questionAsk(request.input);
    if (!content) return deny('That question has nothing to show the person.');
    const answered = await askQuestions(ctx, content, signal);
    if (!answered.ok) return deny(answered.message);
    const asked = Array.isArray(request.input.questions) ? (request.input.questions as { question?: unknown }[]) : [];
    const answers = Object.fromEntries(answered.values.map((v, i) => [String(asked[i]?.question ?? content.questions[i]!.question), v]));
    return { behavior: 'allow', updatedInput: { ...request.input, answers } };
  }

  // Leaving plan mode is the plan's approval. Approved, the session goes on with the chat's own permissions.
  if (request.toolName === 'ExitPlanMode') {
    const goOn = () => allow([{ type: 'setMode', mode: ctx.buildMode === 'default' ? 'default' : 'acceptEdits', destination: 'session' }]);
    if (ctx.planApproved()) return goOn();
    const plan = typeof request.modelInput.plan === 'string' && request.modelInput.plan.trim() ? request.modelInput.plan : 'The plan is in the chat above.';
    const decided = await askPlan(ctx, plan, signal);
    return decided.approved ? goOn() : deny(decided.message);
  }

  // Sideboard's own tools here ask the person, refuse, or judge the call themselves (the GitHub issue
  // tools refuse a change in Plan mode, and the cloud host holds each to the launch). An ask rule still asks.
  if (request.toolName.startsWith('mcp__sideboard__') && request.decisionReasonType !== 'rule') return allow();

  const result = await claudePermissionResult({
    permissionMode: ctx.mode(),
    threadId: ctx.chatId,
    toolName: request.toolName,
    toolInput: request.input,
    options: {
      signal,
      suggestions: request.suggestions,
      ...(request.blockedPath ? { blockedPath: request.blockedPath } : {}),
      ...(request.title ? { title: request.title } : {}),
      ...(request.description ? { description: request.description } : {}),
      ...(request.displayName ? { displayName: request.displayName } : {}),
      ...(request.decisionReason ? { decisionReason: request.decisionReason } : {}),
      ...(request.decisionReasonType ? { decisionReasonType: request.decisionReasonType } : {}),
      suppressAlwaysAllowRule: request.suppressAlwaysAllowRule === true,
      defaultToNo: request.defaultToNo === true,
      requiresUserInteraction: request.requiresUserInteraction === true,
    },
    call: async () => {
      const content = permissionAsk({ ...request, suppressAlwaysAllow: request.suppressAlwaysAllowRule });
      const outcome = await ctx.desk.ask(ctx.chatId, content, { closes: 'turn', signal });
      if (outcome.kind === 'unavailable') return { behavior: 'deny', message: outcome.message };
      if (outcome.kind === 'held') return { behavior: 'deny', message: `Nobody answered the permission prompt. Do not retry it. ${STOP_AND_WAIT}` };
      if (outcome.kind !== 'answered') return { behavior: 'deny', message: 'The permission prompt was taken back without an answer.' };
      const { decision, note, session } = outcome.answer;
      if (decision === 'deny') return { behavior: 'deny', message: `The user denied this action.${note ? ` They wrote: ${note}` : ''}` };
      if (!session) return { behavior: 'allow', decisionClassification: 'user_temporary' };
      const described = describeToolPermission({ threadId: ctx.chatId, ...request });
      const updates = sessionPermissionUpdates({ mcpServerId: mcpServerIdForPermission(request.toolName) ?? undefined, suggestions: request.suggestions, path: described.path });
      return { behavior: 'allow', updatedPermissions: updates, decisionClassification: 'user_permanent' };
    },
  });
  return result.behavior === 'allow' ? allow(result.updatedPermissions) : deny(result.message);
}
