import { useEffect, useState } from 'react';
import { formatPlanQuestionAnswers, type PlanQuestion } from '@sideboard/plan-ask-user';
import {
  COMMENT_SERVICES,
  OUTBOUND_DRAFT_ASKS,
  outboundDraftLookup,
  type MergeDraftFacts,
  type OutboundDraftKind,
  type OutboundDraftView,
} from '@sideboard/outbound-autonomy';
import { ToolImageThumbs } from './ToolImageThumbs';

/** What the row says about a draft, per kind. */
const DRAFT_DETAIL: Record<OutboundDraftKind, (draft: OutboundDraftView) => string> = {
  post: (draft) => {
    const image = draft.images.length ? ' with the image above' : '';
    return `Ship note for PR #${draft.pr}${image}. Nothing reaches X until you tap Post.`;
  },
  image: (draft) => {
    const n = draft.images.length;
    return `${n === 1 ? 'This image' : `These ${n} images`} and caption, as a comment on PR #${draft.pr} in ${draft.repo}. Nothing reaches GitHub until you tap Upload.`;
  },
  merge: (draft) => {
    const into = draft.merge?.base ? ` into ${draft.merge.base}` : '';
    return `An agent wants to merge PR #${draft.pr}${into} in ${draft.repo}. Nothing merges until you tap Merge.`;
  },
  // outboundDraftView always sets `comment` for a comment draft.
  comment: (draft) =>
    `A comment on ${draft.comment!.target}, posted as you. Nothing reaches ${COMMENT_SERVICES[draft.comment!.service]} until you tap Post.`,
};

const NO_DRAFT: Record<OutboundDraftKind, string> = {
  post: 'No draft on file for this text, so Post cannot reach X yet. Open the chat to ask for a new draft.',
  image: 'No draft on file for this caption, so Upload cannot reach GitHub yet. Open the chat to ask for a new draft.',
  merge: 'No merge on file for this pull request (it may have new commits), so Merge cannot go through yet. Open the chat to ask again.',
  comment: 'No draft on file for this comment, so Post cannot send it yet. Open the chat to ask for a new draft.',
};

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** "+120 −30 in 8 files" and the checks on the head the person is answering for. */
function MergeFacts({ facts }: { facts: MergeDraftFacts }) {
  const { checks } = facts;
  return (
    <div className="needs-you-merge-facts">
      <span>
        <span className="needs-you-merge-add">+{facts.additions}</span>{' '}
        <span className="needs-you-merge-del">−{facts.deletions}</span> in {plural(facts.changedFiles, 'file')}
      </span>
      {checks ? (
        <span>
          {checks.passed} passed
          {checks.failed ? <span className="needs-you-merge-failing"> · {checks.failed} failing</span> : null}
          {checks.pending ? ` · ${checks.pending} pending` : null}
        </span>
      ) : (
        <span>No checks reported</span>
      )}
    </div>
  );
}

/**
 * A draft waiting on the autonomy dial: the exact text (a post, an image
 * caption, or a PR or issue comment and where it goes) and images an agent
 * drafted, or the pull request an agent wants to merge (title, diff stat,
 * checks), with the kind's two buttons (Post / Don't post, Upload / Don't
 * upload, Merge / Don't merge). The answer goes back as
 * the ask_user reply; the host records it on the draft so the skill script or
 * merge_gate goes ahead or stops.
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
  // A comment ask names its draft id; the other kinds find their draft by text.
  const lookup = outboundDraftLookup(kind, questions);
  const [draft, setDraft] = useState<OutboundDraftView | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    setDraft(undefined);
    void window.sideboard
      .getOutboundDraft(threadId, kind, lookup)
      .then((next) => {
        if (!cancelled) setDraft(next);
      })
      .catch(() => {
        if (!cancelled) setDraft(null);
      });
    return () => {
      cancelled = true;
    };
  }, [threadId, kind, lookup]);

  function answer(label: string) {
    onSend(formatPlanQuestionAnswers(questions, [{ questionIndex: 0, selected: [label] }]));
  }

  const shown = draft?.images.filter((i) => !i.missing && !i.outside).map((i) => i.path) ?? [];
  const unseen = draft ? draft.images.length - shown.length : 0;
  // Only a merge draft carries merge facts.
  const merge = draft?.merge ? { pr: draft.pr, ...draft.merge } : null;

  return (
    <div className="needs-you-actions needs-you-draft">
      <blockquote className="needs-you-draft-text">
        {merge ? `#${merge.pr} ${merge.title}` : text}
      </blockquote>
      {merge ? <MergeFacts facts={merge} /> : null}
      {shown.length ? <ToolImageThumbs paths={shown} threadId={threadId} /> : null}
      {unseen ? (
        <p className="needs-you-detail">
          {unseen === 1 ? 'An image' : `${unseen} images`} can’t be shown here (no longer on this Mac, or outside the
          checkout). Open the chat before you answer.
        </p>
      ) : null}
      {draft ? (
        <p className="needs-you-detail">{DRAFT_DETAIL[kind](draft)}</p>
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
