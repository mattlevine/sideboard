import { useEffect, useState } from 'react';
import { formatPlanQuestionAnswers, type PlanQuestion } from '@sideboard/plan-ask-user';
import { OUTBOUND_DRAFT_ASKS, type OutboundDraftKind, type OutboundDraftView } from '@sideboard/outbound-autonomy';
import { ToolImageThumbs } from './ToolImageThumbs';

/** What the row says about a draft, per kind. */
function draftDetail(kind: OutboundDraftKind, draft: OutboundDraftView): string {
  if (kind === 'post') {
    const image = draft.images.length ? ' with the image above' : '';
    return `Ship note for PR #${draft.pr}${image}. Nothing reaches X until you tap Post.`;
  }
  const n = draft.images.length;
  return `${n === 1 ? 'This image' : `These ${n} images`} and caption, as a comment on PR #${draft.pr} in ${draft.repo}. Nothing reaches GitHub until you tap Upload.`;
}

const NO_DRAFT: Record<OutboundDraftKind, string> = {
  post: 'No draft on file for this text, so Post cannot reach X yet. Open the chat to ask for a new draft.',
  image: 'No draft on file for this caption, so Upload cannot reach GitHub yet. Open the chat to ask for a new draft.',
};

/**
 * A draft waiting on the autonomy dial: the exact text (a post, or an image
 * caption) and images an agent drafted, with the kind's two buttons (Post /
 * Don't post, Upload / Don't upload). The answer goes back as the ask_user
 * reply; the host records it on the draft so the skill script sends or skips.
 */
export function NeedsYouDraft({
  kind,
  threadId,
  questions,
  busy,
  onSend,
}: {
  kind: OutboundDraftKind;
  threadId: string;
  questions: PlanQuestion[];
  busy: boolean;
  onSend: (text: string) => void;
}) {
  const ask = OUTBOUND_DRAFT_ASKS[kind];
  const text = questions[0]?.question ?? '';
  const [draft, setDraft] = useState<OutboundDraftView | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    setDraft(undefined);
    void window.sideboard
      .getOutboundDraft(threadId, kind, text)
      .then((next) => {
        if (!cancelled) setDraft(next);
      })
      .catch(() => {
        if (!cancelled) setDraft(null);
      });
    return () => {
      cancelled = true;
    };
  }, [threadId, kind, text]);

  function answer(label: string) {
    onSend(formatPlanQuestionAnswers(questions, [{ questionIndex: 0, selected: [label] }]));
  }

  const shown = draft?.images.filter((i) => !i.missing && !i.outside).map((i) => i.path) ?? [];
  const unseen = draft ? draft.images.length - shown.length : 0;

  return (
    <div className="needs-you-actions needs-you-draft">
      <blockquote className="needs-you-draft-text">{text}</blockquote>
      {shown.length ? <ToolImageThumbs paths={shown} threadId={threadId} /> : null}
      {unseen ? (
        <p className="needs-you-detail">
          {unseen === 1 ? 'An image' : `${unseen} images`} can’t be shown here (no longer on this Mac, or outside the
          checkout). Open the chat before you answer.
        </p>
      ) : null}
      {draft ? (
        <p className="needs-you-detail">{draftDetail(kind, draft)}</p>
      ) : draft === null ? (
        <p className="needs-you-detail">{NO_DRAFT[kind]}</p>
      ) : null}
      <div className="needs-you-decisions">
        <button
          type="button"
          className="primary needs-you-decision"
          disabled={busy}
          onClick={() => answer(ask.approve)}
        >
          {ask.approve}
        </button>
        <button type="button" className="needs-you-decision" disabled={busy} onClick={() => answer(ask.decline)}>
          {ask.decline}
        </button>
      </div>
    </div>
  );
}
