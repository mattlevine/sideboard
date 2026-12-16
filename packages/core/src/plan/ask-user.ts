/**
 * Clarifying multiple-choice questions (AskUserQuestion / Sideboard ask_user).
 * For blocked concrete choices — not greetings or invented task menus.
 * Presented in the composer; answers come back on the next user turn.
 */

export interface PlanQuestionOption {
  label: string;
  description?: string;
}

export interface PlanQuestion {
  /** Full question text. */
  question: string;
  /** Short chip label (≤12 chars when from Claude). */
  header?: string;
  multiSelect?: boolean;
  options: PlanQuestionOption[];
  /** The worker asked the person (their preference), not its orchestrator: `answer_ask` refuses it. */
  forPerson?: boolean;
}

export interface PendingPlanQuestions {
  /** Tool call / presentation id (dismiss + dedupe). */
  id: string;
  /**
   * Stable identity of the question set (labels + prompts). Survives live →
   * persist tool-id changes so the UI does not remount after an answer.
   */
  signature: string;
  questions: PlanQuestion[];
  /** Source tool name for debugging. */
  source: string;
}

/** Content key for dismiss / draft reset — not the ephemeral tool call id. */
export function planQuestionsSignature(questions: PlanQuestion[]): string {
  return questions
    .map((q) => {
      const opts = q.options.map((o) => o.label).join('\u001f');
      return `${q.question}\u001e${opts}`;
    })
    .join('\u001d');
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v != null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function parseOptions(raw: unknown): PlanQuestionOption[] {
  if (!Array.isArray(raw)) return [];
  const out: PlanQuestionOption[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ label: item.trim() });
      continue;
    }
    const o = asRecord(item);
    if (!o) continue;
    const label =
      typeof o.label === 'string'
        ? o.label.trim()
        : typeof o.text === 'string'
          ? o.text.trim()
          : typeof o.title === 'string'
            ? o.title.trim()
            : '';
    if (!label) continue;
    const description =
      typeof o.description === 'string' && o.description.trim()
        ? o.description.trim()
        : undefined;
    out.push({ label, description });
  }
  return out;
}

function parseOneQuestion(raw: unknown): PlanQuestion | null {
  const o = asRecord(raw);
  if (!o) return null;
  const question =
    typeof o.question === 'string'
      ? o.question.trim()
      : typeof o.text === 'string'
        ? o.text.trim()
        : typeof o.prompt === 'string'
          ? o.prompt.trim()
          : '';
  if (!question) return null;
  const options = parseOptions(o.options);
  if (options.length < 1) return null;
  const header =
    typeof o.header === 'string' && o.header.trim()
      ? o.header.trim()
      : undefined;
  const multiSelect = Boolean(o.multiSelect ?? o.multi_select);
  return { question, header, multiSelect, options, ...(o.forPerson === true ? { forPerson: true } : {}) };
}

/** Normalize AskUserQuestion / ask_user tool input into questions. */
export function parsePlanQuestionsInput(
  input: unknown,
): PlanQuestion[] {
  const root = asRecord(input);
  if (!root) return [];
  const list = Array.isArray(root.questions)
    ? root.questions
    : Array.isArray(root.question)
      ? root.question
      : root.question || root.prompt
        ? [root]
        : [];
  // ask_user's forPerson applies to every question in the call.
  const forPerson = root.forPerson === true;
  const out: PlanQuestion[] = [];
  for (const item of list) {
    const q = parseOneQuestion(item);
    if (q) out.push(forPerson ? { ...q, forPerson: true } : q);
  }
  return out;
}

const ASK_USER_TOOL_RE =
  /^(AskUserQuestion|ask_user|mcp__sideboard__ask_user)$/i;

export function isAskUserToolName(name: string | undefined | null): boolean {
  if (!name) return false;
  const base = name.replace(/^mcp__sideboard__/i, '');
  return ASK_USER_TOOL_RE.test(name) || /^ask_user$/i.test(base);
}

/**
 * `set_setting` raises the same card as ask_user: its result carries the
 * question (forPerson). Only a result with questions counts, so a refused call
 * never marks the chat as waiting. Names as each harness shows them: Claude
 * `mcp__sideboard__set_setting`, OpenCode `sideboard_set_setting`, bare.
 */
export function isSettingsCardToolName(name: string | undefined | null): boolean {
  if (!name) return false;
  return /^set_setting$/i.test(name.replace(/^(?:mcp__sideboard(?:_rpc)?__|sideboard_)/i, ''));
}

export type ToolPartLike = {
  type: string;
  id?: string;
  name?: string;
  parentId?: string;
  input?: Record<string, unknown>;
  /** Tool result text. ask_user echoes the questions here when input was empty. */
  result?: string;
  status?: string;
};

/** True when the last top-level tool (not a nested child) is ask_user. */
export function lastTopLevelToolIsAskUser(
  parts: ToolPartLike[] | undefined | null,
): boolean {
  if (!parts?.length) return false;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!;
    if (part.type === 'tool' && !part.parentId) {
      return isQuestionCardPart(part);
    }
  }
  return false;
}

function questionsFromToolResult(part: ToolPartLike): PlanQuestion[] {
  const raw = part.result?.trim();
  if (!raw || !raw.startsWith('{')) return [];
  try {
    return parsePlanQuestionsInput(JSON.parse(raw) as unknown);
  } catch {
    return [];
  }
}

function questionsFromToolPart(part: ToolPartLike): PlanQuestion[] {
  const fromInput = parsePlanQuestionsInput(part.input);
  if (fromInput.length) return fromInput;
  const raw = part.result?.trim();
  if (!raw || !raw.startsWith('{')) return [];
  try {
    return parsePlanQuestionsInput(JSON.parse(raw) as unknown);
  } catch {
    return [];
  }
}

/**
 * A top-level tool part that leaves a question card for the person: ask_user,
 * or a set_setting whose result carries its card.
 */
export function isQuestionCardPart(part: ToolPartLike): boolean {
  if (part.type !== 'tool' || part.parentId) return false;
  if (isAskUserToolName(part.name)) return true;
  return isSettingsCardToolName(part.name) && questionsFromToolResult(part).length > 0;
}

/** Newest top-level ask-user tool with parseable questions. Nested calls do not count. */
export function extractPendingPlanQuestions(
  parts: ToolPartLike[] | undefined | null,
): PendingPlanQuestions | null {
  if (!parts?.length) return null;
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]!;
    if (p.type !== 'tool' || p.parentId) continue;
    const card = isSettingsCardToolName(p.name);
    if (!card && !isAskUserToolName(p.name)) continue;
    const questions = card ? questionsFromToolResult(p) : questionsFromToolPart(p);
    if (!questions.length) continue;
    return {
      id: p.id || `ask-${i}`,
      signature: planQuestionsSignature(questions),
      questions,
      source: p.name || 'ask_user',
    };
  }
  return null;
}

/** Sidebar ask_user highlight, including questions stamped at call time. */
export interface AskBlockSnapshot {
  source?: string;
  at?: string;
  questionSignature?: string;
  questions?: PlanQuestion[];
  /** Set once the picker is in the live stream. A mid-turn stamp omits it. */
  onScreen?: boolean;
}

function pendingFromAskBlock(
  block: AskBlockSnapshot | null | undefined,
  dismissedQuestionSignature?: string | null,
): PendingPlanQuestions | null {
  if (!block || block.source !== 'ask_user' || !block.questions?.length) return null;
  const dismissed = dismissedQuestionSignature?.trim();
  if (dismissed && (!block.questionSignature || block.questionSignature === dismissed)) {
    return null;
  }
  const signature =
    block.questionSignature?.trim() || planQuestionsSignature(block.questions);
  return {
    id: `ask-block:${signature}`,
    signature,
    questions: block.questions,
    source: 'ask_user',
  };
}

/**
 * True when no later user reply has landed after this ask.
 * Host continue prompts are user rows but not answers — they keep the block.
 */
export function askBlockStillWaiting(
  block: AskBlockSnapshot | null | undefined,
  messages: Array<{ role: string; ts?: string; origin?: string }> | undefined | null,
): boolean {
  if (!messages?.length) return Boolean(block?.at);
  const askedAt = block?.at;
  if (!askedAt) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== 'user' || message.origin === 'continue') continue;
    if (!message.ts) return true;
    return askedAt > message.ts;
  }
  return true;
}

/**
 * Questions still waiting on the user. After they reply (composer picker or
 * a normal chat message — persisted or in-flight), this is null so the panel
 * does not remount from the previous agent turn.
 */
export function latestPendingPlanQuestions(input: {
  messages: Array<{ role: string; parts?: ToolPartLike[]; ts?: string; origin?: string }>;
  liveParts?: ToolPartLike[] | null;
  /** Optimistic user send not yet in `messages`. */
  userReplied?: boolean;
  /**
   * Sidebar highlight. The chat picker uses it when the transcript tool
   * call is missing or stored its result without the original input.
   */
  agentBlock?: AskBlockSnapshot | null;
  dismissedQuestionSignature?: string | null;
  /**
   * Hide a mid-turn stamp until the ask is in the stream (or the turn
   * ends). Once the picker is on screen, a later tool must not hide it.
   */
  status?: string;
}): PendingPlanQuestions | null {
  if (input.userReplied) return null;

  const dismissed = input.dismissedQuestionSignature?.trim();
  const accept = (pending: PendingPlanQuestions | null): PendingPlanQuestions | null => {
    if (!pending) return null;
    if (dismissed && pending.signature === dismissed) return null;
    return pending;
  };
  const fromBlock = () =>
    pendingFromAskBlock(input.agentBlock, input.dismissedQuestionSignature);

  // The tool returns immediately, so the model often calls something else
  // before the user can answer. Keep the newest unanswered ask on screen.
  const liveAsk = accept(extractPendingPlanQuestions(input.liveParts));
  if (liveAsk) return liveAsk;

  const last = input.messages[input.messages.length - 1];
  if (last?.role === 'agent') {
    const fromTranscript = accept(extractPendingPlanQuestions(last.parts));
    if (fromTranscript) return fromTranscript;
  }

  // Stamp lands when ask_user is called, before the tool is in the stream.
  // Don't show that early copy while the turn is still running, unless the
  // picker was already up (a later tool or a trimmed live buffer must not
  // yank it).
  if (
    (input.status === 'running' || input.status === 'queued') &&
    !input.agentBlock?.onScreen
  ) {
    return null;
  }

  const stamped = fromBlock();
  if (stamped && askBlockStillWaiting(input.agentBlock, input.messages)) {
    return stamped;
  }
  return null;
}

export interface PlanQuestionAnswer {
  questionIndex: number;
  /** Selected option labels (empty when only Other). */
  selected: string[];
  /** Free-text Other response. */
  other?: string;
}

export const PLAN_QUESTION_ANSWERS_PREFIX = 'Answers to your questions:';

/** True when a user message is the composer picker’s formatted answers. */
export function isPlanQuestionAnswersMessage(text: string): boolean {
  return text.startsWith(PLAN_QUESTION_ANSWERS_PREFIX);
}

/** The picked labels (and Other text) in formatted answers: each `   → …` line, in order. */
export function pickedAnswerLines(message: string): string[] {
  return [...message.matchAll(/^\s*→\s*(.+?)\s*$/gm)].map((m) => m[1]!);
}

/** Format answers as a concise user message for the agent. */
/**
 * A header or label in bold, its own text kept exactly (code spans, globs).
 * Text that already holds `**` is wrapped in `__` instead, so the wrapper
 * never closes early (`**Pick **one****`). Text holding both stays plain.
 */
function boldLabel(text: string): string {
  const label = text.trim();
  if (!label.includes('**')) return `**${label}**`;
  if (!label.includes('__')) return `__${label}__`;
  return label;
}

export function formatPlanQuestionAnswers(
  questions: PlanQuestion[],
  answers: PlanQuestionAnswer[],
): string {
  const lines: string[] = [PLAN_QUESTION_ANSWERS_PREFIX, ''];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!;
    const a = answers.find((x) => x.questionIndex === i);
    const header = q.header ? `${boldLabel(q.header)} — ` : '';
    const parts: string[] = [];
    if (a?.selected.length) parts.push(a.selected.join(', '));
    if (a?.other?.trim()) parts.push(a.other.trim());
    const body = parts.length ? parts.join(' · ') : '(no answer)';
    // Hard break so the arrow line stays in the list item and **bold** parses.
    lines.push(`${i + 1}. ${header}${q.question}  `);
    lines.push(`   → ${body}`);
  }
  return lines.join('\n');
}

/** Markdown brief of questions + option meanings for the chat transcript. */
export function formatPlanQuestionsForChat(questions: PlanQuestion[]): string {
  const lines: string[] = ['### Questions for you', ''];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!;
    const header = q.header ? `${boldLabel(q.header)} — ` : '';
    lines.push(`${i + 1}. ${header}${q.question}`);
    for (let oi = 0; oi < q.options.length; oi++) {
      const opt = q.options[oi]!;
      const desc = opt.description?.trim();
      lines.push(
        desc
          ? `   - ${boldLabel(opt.label)} — ${desc}`
          : `   - ${boldLabel(opt.label)}`,
      );
    }
    lines.push('');
  }
  lines.push('_Answer in the composer below._');
  return lines.join('\n').trimEnd();
}

/** Last line of an answer an orchestrator sent (`answer_ask`), so the worker and the person can tell. */
export function orchestratorAnswerNote(title: string): string {
  return `_Answered by ${title.trim() || 'your orchestrator'}, not the person. A later reply from the person overrides it._`;
}

function sameLabel(a: string, b: string): boolean {
  return a.trim().replace(/’/g, "'").toLowerCase() === b.trim().replace(/’/g, "'").toLowerCase();
}

/**
 * One answer string per question into the picker's answer shape: an option
 * label (several, comma-separated, on a multi-select) is picked; anything
 * else is the Other text.
 */
export function planAnswersFromText(questions: PlanQuestion[], texts: readonly string[]): PlanQuestionAnswer[] {
  return questions.map((q, questionIndex) => {
    const raw = (texts[questionIndex] ?? '').trim();
    const whole = q.options.find((o) => sameLabel(o.label, raw));
    if (whole) return { questionIndex, selected: [whole.label] };
    if (!q.multiSelect) return { questionIndex, selected: [], other: raw || undefined };
    const selected: string[] = [];
    const rest: string[] = [];
    for (const part of raw.split(',').map((x) => x.trim()).filter(Boolean)) {
      const hit = q.options.find((o) => sameLabel(o.label, part));
      if (hit) selected.push(hit.label);
      else rest.push(part);
    }
    return { questionIndex, selected, other: rest.length ? rest.join(', ') : undefined };
  });
}

/** An orchestrator's answer: the same formatted reply the phone and desktop send, marked with who answered. */
export function formatOrchestratorPlanAnswers(questions: PlanQuestion[], texts: readonly string[], title: string): string {
  return `${formatPlanQuestionAnswers(questions, planAnswersFromText(questions, texts))}\n\n${orchestratorAnswerNote(title)}`;
}
