import { denyPendingToolPermissions } from '../agents/tool-permission.js';
import { isDismissedAskUserBlock } from '../board/agent-block-view.js';
import {
  extractPendingPlanQuestions,
  isAskUserToolName,
  parsePlanQuestionsInput,
  planQuestionsSignature,
} from '../plan/ask-user.js';
import { extractPresentedPlan, isPresentPlanToolName } from '../plan/plan-present.js';
import { readThread, updateThread } from '../store/thread-store.js';
import type {
  AgentBlock,
  AgentBlockSource,
  AgentDecisionField,
} from '../types/agent-block.js';
import type { MessagePart } from '../types/thread.js';
import { formatAskUserNotifyMessage } from './notify-orchestrator.js';

/** Sidebar / orchestrator reasons stay one line. */
export const MAX_AGENT_BLOCK_REASON = 240;

export function clampBlockReason(raw: string): string {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return 'Waiting on a decision';
  if (text.length <= MAX_AGENT_BLOCK_REASON) return text;
  return `${text.slice(0, MAX_AGENT_BLOCK_REASON - 1)}…`;
}

export function makeAgentBlock(
  source: AgentBlockSource,
  reason: string,
  at = new Date().toISOString(),
): AgentBlock {
  return { source, reason: clampBlockReason(reason), at };
}

function lastTopLevelTool(parts: MessagePart[] | undefined): MessagePart | null {
  if (!parts?.length) return null;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!;
    if (part.type === 'tool' && !part.parentId) return part;
  }
  return null;
}

/**
 * Decision UI in a finished turn. Ask-user wins over plan approval.
 * A long plan write-up with no present_plan / ExitPlanMode is not blocked.
 */
export function decisionBlockFromParts(
  parts: MessagePart[] | undefined,
  planMode: boolean,
  at = new Date().toISOString(),
): AgentBlock | null {
  const last = lastTopLevelTool(parts);
  if (last?.type === 'tool' && isAskUserToolName(last.name)) {
    const pending = extractPendingPlanQuestions(parts);
    const reason = pending
      ? formatAskUserNotifyMessage(pending.questions)
      : 'Waiting for an answer in that chat.';
    return {
      ...makeAgentBlock('ask_user', reason, at),
      onScreen: true,
      ...(pending
        ? { questionSignature: pending.signature, questions: pending.questions }
        : {}),
    };
  }
  if (!planMode || last?.type !== 'tool') return null;
  const exited = /exitplanmode/i.test(last.name ?? '');
  if (!isPresentPlanToolName(last.name) && !exited) return null;
  const presented = extractPresentedPlan(parts);
  if (!presented && !exited) return null;
  const title =
    presented?.title && presented.title !== 'Plan' ? presented.title : '';
  return makeAgentBlock(
    'plan',
    title ? `Waiting for plan approval: ${title}` : 'Waiting for plan approval',
    at,
  );
}

/** Reported and permission prompts outrank an earlier ask_user re-stamp. */
function attentionOutranksAsk(existing: AgentBlock | null | undefined): boolean {
  return existing?.source === 'reported' || existing?.source === 'permission';
}

/**
 * A transcript ask_user with empty input still replaces the stamp. Keep the
 * questions captured when the tool was called so the chat picker can render.
 */
function withStampedQuestions(
  decision: AgentBlock,
  existing: AgentBlock | null | undefined,
): AgentBlock {
  if (decision.source !== 'ask_user' || decision.questions?.length) return decision;
  if (existing?.source !== 'ask_user' || !existing.questions?.length) return decision;
  return {
    ...decision,
    questions: existing.questions,
    questionSignature: decision.questionSignature ?? existing.questionSignature,
  };
}

/**
 * Turn-end block. Errors clear it. A successful or stopped turn keeps a
 * decision in the transcript, or a block stamped earlier in this turn
 * when that tool never showed up in the transcript. An unanswered ask_user
 * stays even when a later tool ran. A skipped question stays down. A plan
 * stamp is stale once a later top-level tool runs. A present_artifact or
 * present_schema mark stays until the person answers, including after a
 * later tool, and drops when a later present of that kind omits the mark.
 * Reported and permission blocks are not replaced by an earlier ask or
 * decision. Reported blocks stay until the next user message.
 */
export function agentBlockAfterTurn(input: {
  existing: AgentBlock | null | undefined;
  parts: MessagePart[] | undefined;
  planMode: boolean;
  failed: boolean;
  dismissedQuestionSignature?: string | null;
}): AgentBlock | null {
  if (input.failed) return null;
  const decision = decisionBlockFromParts(input.parts, input.planMode);
  if (decision) {
    if (decision.source === 'ask_user' && attentionOutranksAsk(input.existing)) {
      return input.existing ?? null;
    }
    const next = withStampedQuestions(decision, input.existing);
    if (isDismissedAskUserBlock(next, input.dismissedQuestionSignature)) {
      return input.existing?.source === 'reported' ? input.existing : null;
    }
    return next;
  }
  const pending = extractPendingPlanQuestions(input.parts);
  if (pending && attentionOutranksAsk(input.existing)) {
    return input.existing ?? null;
  }
  if (pending) {
    const kept = withStampedQuestions(
      {
        ...makeAgentBlock(
          'ask_user',
          formatAskUserNotifyMessage(pending.questions),
          input.existing?.source === 'ask_user' ? input.existing.at : undefined,
        ),
        onScreen: true,
        questionSignature: pending.signature,
        questions: pending.questions,
      },
      input.existing,
    );
    if (!isDismissedAskUserBlock(kept, input.dismissedQuestionSignature)) return kept;
  } else if (
    input.existing?.source === 'ask_user' &&
    input.existing.onScreen &&
    input.existing.questions?.length &&
    !isDismissedAskUserBlock(input.existing, input.dismissedQuestionSignature)
  ) {
    // Live buffer no longer contains the tool (trimmed, or a follow-up turn).
    return input.existing;
  }
  const presented = latestPresentedDecision(input.parts);
  if (presented.status === 'marked') {
    if (attentionOutranksAsk(input.existing)) return input.existing ?? null;
    return preferDecisionStamp(input.existing, presented.block);
  }
  if (
    presented.status === 'absent' &&
    input.existing?.source === 'decision' &&
    input.existing.decision
  ) {
    return input.existing;
  }
  if (
    input.existing &&
    input.existing.source !== 'reported' &&
    lastTopLevelTool(input.parts)
  ) {
    return null;
  }
  if (isDismissedAskUserBlock(input.existing, input.dismissedQuestionSignature)) return null;
  return input.existing ?? null;
}

export function clearAgentBlock(threadId: string): void {
  const thread = readThread(threadId);
  if (!thread?.agentBlock && !thread?.dismissedQuestionSignature) return;
  updateThread(threadId, { agentBlock: null, dismissedQuestionSignature: null });
}

/**
 * The question UI for this signature is no longer active (skipped, or the
 * user sent their own message instead). Drop the sidebar / board ask
 * highlight so it does not stick around after they choose not to answer.
 * Plan, permission, and reported highlights stay.
 */
export function dismissAskUserQuestion(threadId: string, signature: string): void {
  const thread = readThread(threadId);
  if (!thread || thread.status === 'archived') return;
  const sig = signature.trim();
  if (!sig) return;
  const clearBlock = thread.agentBlock?.source === 'ask_user';
  if (thread.dismissedQuestionSignature === sig && !clearBlock) return;
  updateThread(threadId, {
    dismissedQuestionSignature: sig,
    ...(clearBlock ? { agentBlock: null } : {}),
  });
}

function askBlocksEqual(
  a: AgentBlock | null | undefined,
  b: AgentBlock | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.source === b.source &&
    a.reason === b.reason &&
    a.at === b.at &&
    a.onScreen === b.onScreen &&
    a.questionSignature === b.questionSignature &&
    decisionIdentity(a) === decisionIdentity(b)
  );
}

/**
 * Live-stream counterpart to settle. Mark an ask_user block on-screen once
 * that tool is in the stream, and keep it when a later tool runs so the
 * composer picker does not flash and vanish. A reported or permission block
 * stays. A skipped signature is not stamped again.
 */
export function askBlockAfterLiveParts(
  existing: AgentBlock | null | undefined,
  parts: MessagePart[] | undefined,
  dismissedQuestionSignature?: string | null,
): AgentBlock | null {
  if (attentionOutranksAsk(existing)) return existing ?? null;
  if (isDismissedAskUserBlock(existing, dismissedQuestionSignature)) return null;
  const dismissed = dismissedQuestionSignature?.trim() ?? '';
  let pending = extractPendingPlanQuestions(parts);
  if (dismissed && pending?.signature === dismissed) pending = null;
  const last = lastTopLevelTool(parts);
  if (last?.type === 'tool' && isAskUserToolName(last.name)) {
    if (existing?.source === 'ask_user' && existing.onScreen) return existing;
    const questions = pending?.questions ?? existing?.questions;
    if (!questions?.length) {
      return existing?.source === 'ask_user'
        ? { ...existing, onScreen: true }
        : existing ?? null;
    }
    const at = existing?.source === 'ask_user' ? existing.at : undefined;
    return {
      ...makeAgentBlock('ask_user', formatAskUserNotifyMessage(questions), at),
      onScreen: true,
      questionSignature:
        pending?.signature ?? existing?.questionSignature,
      questions,
    };
  }
  if (pending) {
    if (existing?.source === 'ask_user' && existing.onScreen && existing.questions?.length) {
      return existing;
    }
    const at = existing?.source === 'ask_user' ? existing.at : undefined;
    return {
      ...makeAgentBlock('ask_user', formatAskUserNotifyMessage(pending.questions), at),
      onScreen: true,
      questionSignature: pending.signature,
      questions: pending.questions,
    };
  }
  if (existing?.source === 'ask_user' && existing.onScreen && existing.questions?.length) {
    return existing;
  }
  if (last && existing?.source === 'ask_user') return null;
  if (existing?.source === 'decision') {
    const presented = latestPresentedDecision(parts);
    if (presented.status === 'plain') return null;
    if (presented.status === 'marked') return preferDecisionStamp(existing, presented.block);
  }
  return existing ?? null;
}

export function syncAskUserBlockFromLive(
  threadId: string,
  parts: MessagePart[] | undefined,
): void {
  const thread = readThread(threadId);
  if (!thread || thread.status === 'archived') return;
  const next = askBlockAfterLiveParts(
    thread.agentBlock,
    parts,
    thread.dismissedQuestionSignature,
  );
  if (askBlocksEqual(thread.agentBlock, next)) return;
  updateThread(threadId, { agentBlock: next });
}

export function writeAgentBlock(threadId: string, block: AgentBlock): void {
  const thread = readThread(threadId);
  if (!thread || thread.status === 'archived') return;
  updateThread(threadId, { agentBlock: block });
}

export function settleAgentBlock(
  threadId: string,
  parts: MessagePart[] | undefined,
  failed: boolean,
): void {
  denyPendingToolPermissions(threadId);
  const thread = readThread(threadId);
  if (!thread || thread.status === 'archived') return;
  const next = agentBlockAfterTurn({
    existing: thread.agentBlock,
    parts,
    planMode: Boolean(thread.planMode),
    failed,
    dismissedQuestionSignature: thread.dismissedQuestionSignature,
  });
  const prev = thread.agentBlock ?? null;
  if (prev === next) return;
  if (
    prev &&
    next &&
    prev.source === next.source &&
    prev.reason === next.reason &&
    prev.at === next.at &&
    prev.questionSignature === next.questionSignature &&
    planQuestionsSignature(prev.questions ?? []) ===
      planQuestionsSignature(next.questions ?? []) &&
    decisionIdentity(prev) === decisionIdentity(next)
  ) {
    return;
  }
  updateThread(threadId, { agentBlock: next });
}

export function chatBlockedSuffix(thread: { agentBlock?: { reason?: string } | null }): string {
  const raw = thread.agentBlock?.reason;
  if (!raw?.trim()) return '';
  return `  blocked:${raw.replace(/\s+/g, ' ').slice(0, 80)}`;
}

export function agentBlockFields(thread: {
  agentBlock?: { reason?: string; source?: AgentBlockSource } | null;
}): { blockedReason: string | null; blockedSource: AgentBlockSource | null } {
  return {
    blockedReason: thread.agentBlock?.reason ?? null,
    blockedSource: thread.agentBlock?.source ?? null,
  };
}

const MAX_DECISION_FIELDS = 6;
const MAX_DECISION_OPTIONS = 6;

function decisionIdentity(block: AgentBlock | null | undefined): string {
  const decision = block?.decision;
  if (!decision) return '';
  const fields = (decision.fields ?? [])
    .map((field) =>
      [
        field.name,
        field.label,
        field.type ?? '',
        field.required ? '1' : '0',
        field.value ?? '',
        (field.options ?? []).join('\u0002'),
      ].join('\u0001'),
    )
    .join('\u0003');
  return [
    decision.kind,
    decision.id,
    decision.title,
    decision.mode ?? '',
    decision.summary ?? '',
    fields,
  ].join('\u0001');
}

function presentToolKind(name: string | undefined): 'artifact' | 'schema' | null {
  const short = (name ?? '').split('__').pop() ?? '';
  if (/^present_artifact$/i.test(short)) return 'artifact';
  if (/^present_schema$/i.test(short)) return 'schema';
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function oneLine(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

/** Plain text for the Needs you row. The full document stays off the block. */
function decisionExcerpt(content: string): string {
  const stripped = content
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  return oneLine(stripped, 180);
}

function fieldLabel(name: string, spec: Record<string, unknown>): string {
  const title = str(spec.title).trim();
  if (title) return oneLine(title, 40);
  const spaced = name
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim();
  if (!spaced) return 'Field';
  return oneLine(spaced.charAt(0).toUpperCase() + spaced.slice(1), 40);
}

function fieldValue(raw: unknown): string {
  if (typeof raw === 'string') return oneLine(raw, 120);
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  if (typeof raw === 'boolean') return raw ? 'true' : 'false';
  return '';
}

function fieldOptions(spec: Record<string, unknown>): string[] | undefined {
  if (!Array.isArray(spec.enum)) return undefined;
  const options: string[] = [];
  for (const item of spec.enum) {
    if (options.length >= MAX_DECISION_OPTIONS) break;
    if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
      const label = oneLine(String(item), 40);
      if (label) options.push(label);
    }
  }
  return options.length ? options : undefined;
}

function schemaFields(input: Record<string, unknown>): AgentDecisionField[] {
  const resource = asRecord(input.resource);
  const schema =
    asRecord(resource?.schema) ?? asRecord(resource?.json_schema) ?? asRecord(input.schema);
  const props = asRecord(schema?.properties);
  if (!props) return [];
  const required = new Set(
    Array.isArray(schema?.required)
      ? schema.required.filter((item): item is string => typeof item === 'string')
      : [],
  );
  const record = asRecord(input.record);
  const data = asRecord(record?.data) ?? asRecord(record?.fields) ?? {};
  const fields: AgentDecisionField[] = [];
  for (const [name, raw] of Object.entries(props)) {
    if (fields.length >= MAX_DECISION_FIELDS) break;
    const spec = asRecord(raw) ?? {};
    const type = str(spec.type);
    if (type === 'object' || type === 'array') continue;
    const options = fieldOptions(spec);
    const value = fieldValue(data[name]);
    fields.push({
      name,
      label: fieldLabel(name, spec),
      ...(type ? { type } : {}),
      ...(required.has(name) ? { required: true } : {}),
      ...(value ? { value } : {}),
      ...(options ? { options } : {}),
    });
  }
  return fields;
}

/**
 * Block for a present_artifact / present_schema call that set needs_decision.
 * Returns null when the flag is absent, so a normal pane does not join the list.
 */
export function decisionBlockFromInput(
  kind: 'artifact' | 'schema',
  input: Record<string, unknown>,
  at?: string,
): AgentBlock | null {
  if (input.needs_decision !== true) return null;
  const title = oneLine(str(input.title), 80) || (kind === 'schema' ? 'Schema form' : 'Artifact');
  const explicitId = oneLine(
    str(kind === 'artifact' ? input.artifact_id : input.pane_id) || str(input.resource_id),
    80,
  );
  const id = explicitId || `${kind}:${title}`;
  const mode = oneLine(str(kind === 'artifact' ? input.type : input.mode), 20);
  let summary = '';
  let fields: AgentDecisionField[] | undefined;
  if (kind === 'artifact') {
    summary = decisionExcerpt(str(input.content));
    if (summary.toLowerCase() === title.toLowerCase()) summary = '';
  } else {
    const parsed = schemaFields(input);
    if (parsed.length) fields = parsed;
  }
  const reason = kind === 'schema' ? `Complete "${title}"` : `Acknowledge "${title}"`;
  return {
    ...makeAgentBlock('decision', reason, at),
    decision: {
      kind,
      id,
      title,
      ...(mode ? { mode } : {}),
      ...(summary ? { summary } : {}),
      ...(fields ? { fields } : {}),
    },
  };
}

type PresentedScan =
  | { status: 'absent' }
  | { status: 'plain' }
  | { status: 'marked'; block: AgentBlock };

/** Latest top-level present_artifact / present_schema in this turn. */
function latestPresentedDecision(parts: MessagePart[] | undefined): PresentedScan {
  if (!parts?.length) return { status: 'absent' };
  let saw = false;
  let marked: AgentBlock | null = null;
  for (const part of parts) {
    if (part.type !== 'tool' || part.parentId) continue;
    const kind = presentToolKind(part.name);
    if (!kind) continue;
    saw = true;
    const block = decisionBlockFromInput(kind, part.input ?? {});
    marked = block;
  }
  if (!saw) return { status: 'absent' };
  if (marked) return { status: 'marked', block: marked };
  return { status: 'plain' };
}

/**
 * Keep the stamped id and time when the transcript tool omitted artifact_id
 * and the title is the same decision. A new title is a new mark.
 */
function preferDecisionStamp(existing: AgentBlock | null | undefined, built: AgentBlock): AgentBlock {
  if (existing?.source !== 'decision' || !existing.decision || !built.decision) return built;
  if (existing.decision.kind !== built.decision.kind || existing.decision.title !== built.decision.title) {
    return built;
  }
  const generated = /^(artifact|schema):/.test(built.decision.id);
  return {
    ...built,
    at: existing.at,
    decision: {
      ...built.decision,
      id: generated ? existing.decision.id : built.decision.id,
    },
  };
}

/**
 * Mid-turn mark. Permission and reported prompts stay on screen.
 * A call without needs_decision does not write a block.
 */
export function stampPresentedDecision(
  threadId: string | undefined,
  kind: 'artifact' | 'schema',
  input: Record<string, unknown>,
): void {
  const id = threadId?.trim();
  if (!id) return;
  const block = decisionBlockFromInput(kind, input);
  if (!block) return;
  try {
    const thread = readThread(id);
    if (!thread || thread.status === 'archived') return;
    if (thread.agentBlock?.source === 'permission' || thread.agentBlock?.source === 'reported') return;
    const next = preferDecisionStamp(thread.agentBlock, block);
    if (
      thread.agentBlock?.source === next.source &&
      thread.agentBlock.reason === next.reason &&
      thread.agentBlock.at === next.at &&
      decisionIdentity(thread.agentBlock) === decisionIdentity(next)
    ) {
      return;
    }
    writeAgentBlock(id, next);
  } catch {
    /* no thread — the pane still opens */
  }
}

export function stampAskUserBlock(
  resolveCaller: () => { id: string },
  questions: Array<{ question?: string }>,
): string {
  const asked = formatAskUserNotifyMessage(questions);
  const parsed = parsePlanQuestionsInput({ questions });
  const block = makeAgentBlock('ask_user', asked);
  try {
    writeAgentBlock(
      resolveCaller().id,
      parsed.length
        ? {
            ...block,
            questionSignature: planQuestionsSignature(parsed),
            questions: parsed,
          }
        : block,
    );
  } catch {
    /* no thread — picker still returns */
  }
  return asked;
}

export function stampPlanBlock(threadId: string | undefined, title: string | undefined): string {
  const planTitle = title?.trim() || 'Plan';
  if (threadId) {
    const reason = planTitle === 'Plan' ? 'Waiting for plan approval' : `Waiting for plan approval: ${planTitle}`;
    writeAgentBlock(threadId, makeAgentBlock('plan', reason));
  }
  return planTitle;
}

export function stampNotifyBlock(
  threadId: string,
  reason: 'input-required' | 'blocked' | undefined,
  message: string,
): 'input-required' | 'blocked' {
  const resolved = reason ?? 'blocked';
  writeAgentBlock(threadId, makeAgentBlock(resolved === 'input-required' ? 'ask_user' : 'reported', message));
  return resolved;
}
