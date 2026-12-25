import { useState } from 'react';
import {
  formatPlanQuestionAnswers,
  type PlanQuestion,
  type PlanQuestionAnswer,
} from '@sideboard/plan-ask-user';
import { InlineMarkdown } from './InlineMarkdown';
import { MarkdownMessage } from './MarkdownMessage';

/**
 * The answer controls on a Needs you ask card. One question's header and text
 * are the card's subject (NeedsYouList), so only several questions label
 * themselves here.
 */
export function NeedsYouAsk({
  questions,
  busy,
  onSend,
  onValues,
}: {
  questions: PlanQuestion[];
  busy: boolean;
  onSend?: (text: string) => void;
  /** A cloud ask takes one value per question instead of the message text. */
  onValues?: (values: string[]) => void;
}) {
  const send = (answers: PlanQuestionAnswer[]) => {
    if (onValues) onValues(questions.map((_, i) => answerValue(answers[i]!)));
    else onSend?.(formatPlanQuestionAnswers(questions, answers));
  };
  const singleTap =
    questions.length === 1 && !questions[0]?.multiSelect && (questions[0]?.options.length ?? 0) > 0;
  if (singleTap) {
    const question = questions[0]!;
    return (
      <div className="needs-you-choices">
        {question.options.map((option) => (
          <button
            key={option.label}
            type="button"
            className="needs-you-choice"
            disabled={busy}
            onClick={() => send([{ questionIndex: 0, selected: [option.label] }])}
          >
            <ChoiceText label={option.label} description={option.description} />
          </button>
        ))}
      </div>
    );
  }
  return <NeedsYouAskForm questions={questions} busy={busy} onAnswers={send} />;
}

/** An option's label and description. Links draw as text: the whole choice is one click target. */
function ChoiceText({ label, description }: { label: string; description?: string }) {
  return (
    <>
      <InlineMarkdown className="needs-you-choice-label" text={label} links="text" />
      {description ? <InlineMarkdown className="needs-you-choice-desc" text={description} links="text" /> : null}
    </>
  );
}

function NeedsYouAskForm({
  questions,
  busy,
  onAnswers,
}: {
  questions: PlanQuestion[];
  busy: boolean;
  onAnswers: (answers: PlanQuestionAnswer[]) => void;
}) {
  const [picked, setPicked] = useState<string[][]>(() => questions.map(() => []));
  const [notes, setNotes] = useState<string[]>(() => questions.map(() => ''));

  function toggle(index: number, label: string, multi: boolean) {
    setPicked((prev) => {
      const next = prev.map((row) => [...row]);
      const current = new Set(next[index] ?? []);
      if (multi) {
        if (current.has(label)) current.delete(label);
        else current.add(label);
      } else {
        current.clear();
        current.add(label);
      }
      next[index] = [...current];
      return next;
    });
  }

  const ready = questions.every((question, index) => {
    if ((picked[index]?.length ?? 0) > 0) return true;
    if (question.options.length === 0 && notes[index]?.trim()) return true;
    return false;
  });

  function submit() {
    if (!ready || busy) return;
    const answers: PlanQuestionAnswer[] = questions.map((question, index) => ({
      questionIndex: index,
      selected: picked[index] ?? [],
      other: question.options.length === 0 ? notes[index]?.trim() || undefined : undefined,
    }));
    onAnswers(answers);
  }

  return (
    <div className="needs-you-actions">
      {questions.map((question, index) => {
        const several = questions.length > 1;
        const heading = several ? question.question.trim() : '';
        return (
          <div key={question.question} className="needs-you-question">
            {several && question.header ? (
              <div className="needs-you-question-header">
                <InlineMarkdown text={question.header} />
              </div>
            ) : null}
            {heading ? (
              <div className="needs-you-question-text">
                <MarkdownMessage className="md ask-md" text={heading} />
              </div>
            ) : null}
            {question.options.length > 0 ? (
              <div className="needs-you-choices">
                {question.options.map((option) => {
                  const selected = picked[index]?.includes(option.label) ?? false;
                  return (
                    <button
                      key={option.label}
                      type="button"
                      className={`needs-you-choice${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() => toggle(index, option.label, Boolean(question.multiSelect))}
                    >
                      <ChoiceText label={option.label} description={option.description} />
                    </button>
                  );
                })}
              </div>
            ) : (
              <input
                className="needs-you-note"
                value={notes[index] ?? ''}
                disabled={busy}
                placeholder="Your answer"
                aria-label={question.question || 'Your answer'}
                onChange={(e) => {
                  const value = e.target.value;
                  setNotes((prev) => {
                    const next = [...prev];
                    next[index] = value;
                    return next;
                  });
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    submit();
                  }
                }}
              />
            )}
          </div>
        );
      })}
      <button type="button" className="primary needs-you-approve" disabled={busy || !ready} onClick={submit}>
        Answer
      </button>
    </div>
  );
}

function answerValue({ selected, other }: PlanQuestionAnswer): string {
  return selected.join(', ') || (other ?? '');
}
