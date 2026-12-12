import { useEffect, useState } from 'react';
import { formatPlanQuestionAnswers, type PlanQuestion } from '@sideboard/plan-ask-user';
import { POST_DRAFT_APPROVE, POST_DRAFT_DECLINE } from '@sideboard/outbound-autonomy';
import { ToolImageThumbs } from './ToolImageThumbs';

type DraftInfo = { pr: number; image?: { path: string; missing?: boolean } };

/**
 * A post waiting on the autonomy dial: the exact text (and image) an agent
 * drafted, with Post and Don't post. The answer goes back as the ask_user
 * reply; the host records it on the draft so post.mjs can post or skip.
 */
export function NeedsYouPost({
  threadId,
  questions,
  busy,
  onSend,
}: {
  threadId: string;
  questions: PlanQuestion[];
  busy: boolean;
  onSend: (text: string) => void;
}) {
  const text = questions[0]?.question ?? '';
  const [draft, setDraft] = useState<DraftInfo | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    setDraft(undefined);
    void window.sideboard
      .getPostDraft(threadId, text)
      .then((next) => {
        if (!cancelled) setDraft(next);
      })
      .catch(() => {
        if (!cancelled) setDraft(null);
      });
    return () => {
      cancelled = true;
    };
  }, [threadId, text]);

  function answer(label: string) {
    onSend(formatPlanQuestionAnswers(questions, [{ questionIndex: 0, selected: [label] }]));
  }

  return (
    <div className="needs-you-actions needs-you-post">
      <blockquote className="needs-you-post-text">{text}</blockquote>
      {draft?.image ? (
        draft.image.missing ? (
          <p className="needs-you-detail">Image no longer on this Mac</p>
        ) : (
          <ToolImageThumbs paths={[draft.image.path]} threadId={threadId} />
        )
      ) : null}
      {draft ? (
        <p className="needs-you-detail">
          Ship note for PR #{draft.pr}
          {draft.image ? ' with the image above' : ''}. Nothing reaches X until you tap Post.
        </p>
      ) : draft === null ? (
        <p className="needs-you-detail">
          No draft on file for this text, so Post cannot reach X yet. Open the chat to ask for a new draft.
        </p>
      ) : null}
      <div className="needs-you-decisions">
        <button
          type="button"
          className="primary needs-you-decision"
          disabled={busy}
          onClick={() => answer(POST_DRAFT_APPROVE)}
        >
          {POST_DRAFT_APPROVE}
        </button>
        <button
          type="button"
          className="needs-you-decision"
          disabled={busy}
          onClick={() => answer(POST_DRAFT_DECLINE)}
        >
          {POST_DRAFT_DECLINE}
        </button>
      </div>
    </div>
  );
}
