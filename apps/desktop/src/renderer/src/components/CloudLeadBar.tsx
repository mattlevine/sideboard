import { useCloudStatus } from '../lib/cloud-status';
import { ReturnActions } from './ReturnActions';

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/**
 * Who leads this checkout, when it is not simply this Mac
 * (docs/system/self-hosted-cloud.md §25.3, F11).
 */
export function CloudLeadBar({ worktreePath }: { worktreePath: string | null | undefined }) {
  const strip = (p: string) => p.replace(/\/+$/, '');
  const view = useCloudStatus()?.lead?.find((v) => worktreePath && strip(v.path) === strip(worktreePath));
  if (!view) return null;
  const why = view.why ? view.why.replace(/\.+$/, '') : null;
  const text =
    view.state === 'paused' && view.starting
      ? `Paused: your cloud is taking this over and hasn’t started it yet${why ? ` (${why})` : ''}. If it can’t, it goes on here.`
      : view.state === 'paused'
      ? `Paused: this Mac can’t reach your cloud.${why ? ` Your cloud can’t continue it yet: ${why}.` : view.at ? ` From ${clock(view.at)} your cloud may continue it.` : ''}`
      : view.state === 'cloud'
        ? `Your cloud took this over${view.at ? ` at ${clock(view.at)}` : ''}. Nothing of it runs on this Mac.${why ? ` It isn’t running there yet: ${why}.` : ''}`
        : view.state === 'unconfirmed'
          ? 'Waiting to hear from your cloud before anything runs here.'
          : view.state === 'uncovered'
            ? view.failed
              ? `Your cloud couldn’t continue this: ${why}. It is still with this Mac.`
              : `If this Mac drops now, your cloud won’t continue this: ${why}.`
          : view.state === 'returned'
            ? 'Back from your cloud.'
            : 'Working here without your cloud. If it continued this, both histories are kept.';
  return (
    <div className="cloud-lead-bar" role="status">
      <span>
        {text}
        {view.note ? ` ${view.note.charAt(0).toUpperCase()}${view.note.slice(1)}` : ''}
        {view.paths?.length ? ` (${view.paths.join(', ')})` : ''}
      </span>
      {view.state === 'paused' || view.state === 'unconfirmed' || view.stuck ? (
        <button type="button" className="plan-ready-btn" onClick={() => void window.sideboard.keepWorkingHere(view.path)}>
          Keep working here
        </button>
      ) : null}
      {view.state === 'cloud' && !view.pending ? (
        <button type="button" className="plan-ready-btn" title="Stops the turns in your cloud and brings the work back" onClick={() => void window.sideboard.moveHereNow(view.path)}>
          Move here now
        </button>
      ) : null}
      {view.pending || view.state === 'returned' ? <ReturnActions view={view} /> : null}
    </div>
  );
}
