import type { RemoteAskQuestion } from './protocol.js';

/** Options the open chat and the Needs you list both send as a prompt. */
export function phoneAskQuestions(
  questions: Array<{ question: string; header?: string; multiSelect?: boolean; options: Array<{ label: string; description?: string }> }>,
): RemoteAskQuestion[] {
  return questions.map((question) => {
    const header = question.header?.trim();
    return {
      question: question.question,
      ...(header ? { header } : {}),
      ...(question.multiSelect ? { multiSelect: true } : {}),
      options: question.options.map(({ label, description }) => (description ? { label, description } : { label })),
    };
  });
}

export type PhoneListAskQuestion = RemoteAskQuestion;

export interface PhoneListAsk {
  questions: PhoneListAskQuestion[];
}

/** The ask a Needs you row answers in place. */
export function phoneListAsk(
  questions: Array<{ question: string; header?: string; multiSelect?: boolean; options: Array<{ label: string; description?: string }> }>,
): PhoneListAsk {
  return {
    questions: phoneAskQuestions(questions),
  };
}
