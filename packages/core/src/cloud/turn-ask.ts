import type { ApprovalAsk } from './approvals.js';
import { canonicalJson, sha256B64url, utf8 } from './encoding.js';

/**
 * What a cloud turn asks its person, and what they answer
 * (docs/system/self-hosted-cloud.md §26.1, F2). One shape for the three asks a
 * turn can block on: questions, a permission prompt and a plan. An answer counts
 * only with a person's device signature over these exact bytes
 * (`turnAnswerAsk`), so neither an agent nor the cloud host can give one. Pure
 * (no Node APIs): the workspace, the Mac and the phone all read it.
 */

export type TurnAskOption = { label: string; description?: string };
export type TurnAskQuestion = { question: string; header?: string; multiSelect?: boolean; options: TurnAskOption[] };

export type TurnAsk =
  /** `other`: the person may write their own answer, as the Mac's picker lets them. */
  | { kind: 'question'; questions: TurnAskQuestion[]; other: boolean }
  /** `detail` is what would run; `cut` says some of it is not shown. `session`: "allow for this session" is offered. */
  | { kind: 'permission'; tool: string; title: string; detail: string; cut: boolean; session: boolean }
  | { kind: 'plan'; plan: string; cut: boolean };

export type TurnAnswer = {
  /** A question: answered, or dismissed. A permission: allow or deny. A plan: approve, or keep planning. */
  decision: 'allow' | 'deny';
  /** One per question, in order; several picks are joined with `, `. */
  values?: string[];
  /** What the person wrote with a deny or a "keep planning". */
  note?: string;
  /** Allow for the rest of this session. */
  session?: boolean;
};

export const TURN_ASK_LIMITS = { questions: 4, options: 8, question: 1000, header: 40, label: 100, description: 300, tool: 200, title: 300, detail: 4000, plan: 12_000, value: 2000, note: 4000 } as const;

const L = TURN_ASK_LIMITS;
export const ALLOW = 'Allow';
export const ALLOW_SESSION = 'Allow for this session';
export const DENY = 'Deny';
export const APPROVE_PLAN = 'Approve';
export const KEEP_PLANNING = 'Keep planning';

/** `text` within `max`, and whether anything was left off. */
export function cutText(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  const tail = `\n… ${text.length - max} more characters are not shown.`;
  return { text: `${text.slice(0, Math.max(0, max - 60))}${tail}`.slice(0, max), cut: true };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const exact = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));

function readQuestion(raw: unknown): TurnAskQuestion | null {
  if (!isObject(raw) || !exact(raw, ['question', 'header', 'multiSelect', 'options'])) return null;
  if (!text(raw.question, L.question) || !Array.isArray(raw.options) || raw.options.length > L.options) return null;
  if (raw.header !== undefined && !text(raw.header, L.header)) return null;
  if (raw.multiSelect !== undefined && typeof raw.multiSelect !== 'boolean') return null;
  const options: TurnAskOption[] = [];
  for (const o of raw.options) {
    if (!isObject(o) || !exact(o, ['label', 'description']) || !text(o.label, L.label) || !o.label) return null;
    if (o.description !== undefined && !text(o.description, L.description)) return null;
    options.push({ label: o.label, ...(o.description !== undefined ? { description: o.description as string } : {}) });
  }
  return { question: raw.question, ...(raw.header !== undefined ? { header: raw.header as string } : {}), ...(raw.multiSelect !== undefined ? { multiSelect: raw.multiSelect } : {}), options };
}

/**
 * A journaled ask, or null. Strict: a device shows exactly what it signs, so a
 * shape it cannot read in full is one it cannot answer.
 */
export function readTurnAsk(raw: unknown): TurnAsk | null {
  if (!isObject(raw)) return null;
  if (raw.kind === 'question') {
    if (!exact(raw, ['kind', 'questions', 'other']) || typeof raw.other !== 'boolean') return null;
    if (!Array.isArray(raw.questions) || raw.questions.length === 0 || raw.questions.length > L.questions) return null;
    const questions = raw.questions.map(readQuestion);
    return questions.every((q) => q !== null) ? { kind: 'question', questions: questions as TurnAskQuestion[], other: raw.other } : null;
  }
  if (raw.kind === 'permission') {
    if (!exact(raw, ['kind', 'tool', 'title', 'detail', 'cut', 'session'])) return null;
    const { tool, title, detail, cut, session } = raw;
    if (!text(tool, L.tool) || !text(title, L.title) || !text(detail, L.detail) || typeof cut !== 'boolean' || typeof session !== 'boolean') return null;
    return { kind: 'permission', tool, title, detail, cut, session };
  }
  if (raw.kind === 'plan') {
    if (!exact(raw, ['kind', 'plan', 'cut']) || !text(raw.plan, L.plan) || typeof raw.cut !== 'boolean') return null;
    return { kind: 'plan', plan: raw.plan, cut: raw.cut };
  }
  return null;
}

/** The one line a list shows. */
export function turnAskHeader(ask: TurnAsk): string {
  if (ask.kind === 'question') return ask.questions[0]!.question.slice(0, 200);
  return (ask.kind === 'permission' ? ask.title : 'Approve this plan?').slice(0, 200);
}

/** The one-tap choices, where one tap answers the whole ask; empty where it takes more. */
export function turnAskOptions(ask: TurnAsk): string[] {
  if (ask.kind === 'permission') return [ALLOW, ...(ask.session ? [ALLOW_SESSION] : []), DENY];
  if (ask.kind === 'plan') return [APPROVE_PLAN, KEEP_PLANNING];
  const [q, ...rest] = ask.questions;
  return rest.length === 0 && q && !q.multiSelect ? q.options.map((o) => o.label) : [];
}

/** A tapped choice, or typed text, as an answer; null when this ask does not take it. */
export function answerFromChoice(ask: TurnAsk, choice: string): TurnAnswer | null {
  if (ask.kind === 'permission') {
    if (choice === ALLOW) return { decision: 'allow' };
    if (choice === ALLOW_SESSION && ask.session) return { decision: 'allow', session: true };
    return choice === DENY ? { decision: 'deny' } : null;
  }
  if (ask.kind === 'plan') {
    if (choice === APPROVE_PLAN) return { decision: 'allow' };
    if (choice === KEEP_PLANNING) return { decision: 'deny' };
    // Anything else typed is what to change.
    return choice.trim() ? checkTurnAnswer(ask, { decision: 'deny', note: choice }) : null;
  }
  return ask.questions.length === 1 ? checkTurnAnswer(ask, { decision: 'allow', values: [choice] }) : null;
}

/** An answer this ask takes, rebuilt with only its own fields, or null. */
export function checkTurnAnswer(ask: TurnAsk, raw: unknown): TurnAnswer | null {
  if (!isObject(raw) || !exact(raw, ['decision', 'values', 'note', 'session'])) return null;
  const { decision, values, note, session } = raw;
  if (decision !== 'allow' && decision !== 'deny') return null;
  if (note !== undefined && (!text(note, L.note) || decision !== 'deny')) return null;
  if (session !== undefined && (session !== true || decision !== 'allow' || ask.kind !== 'permission' || !ask.session)) return null;
  if (ask.kind !== 'question') {
    if (values !== undefined) return null;
    return { decision, ...(note ? { note: note as string } : {}), ...(session ? { session } : {}) };
  }
  if (decision === 'deny') return values === undefined ? { decision, ...(note ? { note: note as string } : {}) } : null;
  if (!Array.isArray(values) || values.length !== ask.questions.length) return null;
  for (const [i, value] of values.entries()) {
    if (!text(value, L.value) || !value.trim()) return null;
    const q = ask.questions[i]!;
    const labels = q.options.map((o) => o.label);
    // Without an "other" answer, only the offered choices count.
    if (!ask.other && labels.length > 0 && !(q.multiSelect ? value.split(', ').every((v) => labels.includes(v)) : labels.includes(value))) return null;
  }
  return { decision, values: [...(values as string[])] };
}

/** The answer in words, for "Answered on your phone at …" and for the message that continues a chat. */
export function answerText(ask: TurnAsk, answer: TurnAnswer): string {
  if (ask.kind === 'permission') return answer.decision === 'deny' ? DENY : answer.session ? ALLOW_SESSION : ALLOW;
  if (ask.kind === 'plan') return answer.decision === 'allow' ? APPROVE_PLAN : KEEP_PLANNING;
  return answer.decision === 'deny' ? 'Dismissed' : (answer.values ?? []).join(' · ');
}

const digest = (value: unknown) => sha256B64url(utf8(canonicalJson(value)));

/**
 * What a person's device signs (`sideboard-approval/v1`, kind `turn-ask`): this
 * ask, in this chat of this workspace, and this answer. The workspace builds the
 * same from its own record and compares field by field.
 */
export function turnAnswerAsk(input: { askId: string; workspaceId: string; chatId: string; ask: TurnAsk; answer: TurnAnswer }): ApprovalAsk<'turn-ask'> {
  return { kind: 'turn-ask', askId: input.askId, workspace: input.workspaceId, chat: input.chatId, askSha256: digest(input.ask), answerSha256: digest(input.answer) };
}
