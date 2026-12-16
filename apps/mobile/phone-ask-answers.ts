import {
  formatPlanQuestionAnswers,
  type PlanQuestion,
  type PlanQuestionAnswer,
} from '../../packages/core/src/plan/ask-user';

/**
 * A phone ask's answers, kept per question the way the desktop card keeps them
 * (`PlanQuestionsPanel`): picking in one question never answers or dismisses
 * another. The ask is sent once, every question answered, in the desktop's
 * format, so each answer stays tied to its question.
 */
export type AskQuestionLike = Pick<PlanQuestion, 'question' | 'header' | 'multiSelect'> & {
  options: { label: string; description?: string }[];
};

export type AskDraft = { selected: string[]; other: string };

export function emptyAskDrafts(questions: readonly AskQuestionLike[]): AskDraft[] {
  return questions.map(() => ({ selected: [], other: '' }));
}

function patch(drafts: readonly AskDraft[], index: number, next: AskDraft): AskDraft[] {
  return drafts.map((d, i) => (i === index ? next : d));
}

/** One choice replaces the last (and clears Other); a multi-select question toggles. */
export function pickAskOption(
  questions: readonly AskQuestionLike[],
  drafts: readonly AskDraft[],
  index: number,
  label: string,
): AskDraft[] {
  const d = drafts[index] ?? { selected: [], other: '' };
  if (questions[index]?.multiSelect) {
    const selected = d.selected.includes(label) ? d.selected.filter((l) => l !== label) : [...d.selected, label];
    return patch(drafts, index, { ...d, selected });
  }
  return patch(drafts, index, { selected: [label], other: '' });
}

/** Typing Other is that question's answer; on a one-choice question it replaces a picked option. */
export function setAskOther(
  questions: readonly AskQuestionLike[],
  drafts: readonly AskDraft[],
  index: number,
  text: string,
): AskDraft[] {
  const d = drafts[index] ?? { selected: [], other: '' };
  const selected = questions[index]?.multiSelect || !text.trim() ? d.selected : [];
  return patch(drafts, index, { selected, other: text });
}

export function askAnswered(draft: AskDraft | undefined): boolean {
  return Boolean(draft && (draft.selected.length > 0 || draft.other.trim()));
}

export function askReady(questions: readonly AskQuestionLike[], drafts: readonly AskDraft[]): boolean {
  return questions.length > 0 && questions.every((_, i) => askAnswered(drafts[i]));
}

/**
 * A tap answers the whole ask only when it is one one-choice question: nothing
 * else is waiting. Otherwise the ask needs Send once every question is answered.
 */
export function askSendsOnPick(questions: readonly AskQuestionLike[]): boolean {
  return questions.length === 1 && !questions[0]!.multiSelect;
}

/** The desktop's answer message: each question with its answer under it. */
export function askAnswerText(questions: readonly AskQuestionLike[], drafts: readonly AskDraft[]): string {
  const answers: PlanQuestionAnswer[] = questions.map((_, i) => ({
    questionIndex: i,
    selected: drafts[i]?.selected ?? [],
    ...(drafts[i]?.other.trim() ? { other: drafts[i]!.other.trim() } : {}),
  }));
  return formatPlanQuestionAnswers(questions as PlanQuestion[], answers);
}
