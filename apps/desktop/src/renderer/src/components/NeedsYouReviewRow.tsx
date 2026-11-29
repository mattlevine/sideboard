import type { NeedsYouReviewPr } from '../lib/home-board';

/** A pull request waiting on this person's review. Open goes to that workspace. */
export function NeedsYouReviewRow({
  pr,
  busy,
  disabled,
  error,
  onOpen,
}: {
  pr: NeedsYouReviewPr;
  busy: boolean;
  disabled: boolean;
  error: string;
  onOpen: () => void;
}) {
  const label = `${pr.repoName} pull request ${pr.number}, ${pr.title}. Opens the workspace.`;
  return (
    <article
      className={`board-card needs-you-card needs-you-review${busy ? ' is-busy' : ''}`}
      aria-busy={busy}
    >
      <div className="needs-you-kicker">
        <span className="needs-you-kind is-review">Review</span>
        <span className="needs-you-sep" aria-hidden>·</span>
        <span className="board-badge is-review">{`#${pr.number}`}</span>
        <button type="button" className="needs-you-open" disabled={busy || disabled} onClick={onOpen}>
          {busy ? 'Opening…' : 'Open'}
        </button>
      </div>
      <div className="needs-you-where">
        <span className="needs-you-project">{pr.repoName}</span>
      </div>
      <button
        type="button"
        className="board-open needs-you-title"
        disabled={busy || disabled}
        aria-label={label}
        onClick={onOpen}
      >
        {pr.title}
      </button>
      <p className="needs-you-detail">Review requested</p>
      {error ? <p className="needs-you-error">{error}</p> : null}
    </article>
  );
}
