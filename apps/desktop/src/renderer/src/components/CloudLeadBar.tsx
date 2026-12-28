import { cloudLeadBanner } from '../lib/cloud-lead-banner';
import { useCloudStatus } from '../lib/cloud-status';
import { ReturnActions } from './ReturnActions';

/**
 * Who leads this checkout, when it is not simply this Mac
 * (docs/system/self-hosted-cloud.md §25.3, F11).
 */
export function CloudLeadBar({ worktreePath }: { worktreePath: string | null | undefined }) {
  const strip = (p: string) => p.replace(/\/+$/, '');
  const view = useCloudStatus()?.lead?.find((v) => worktreePath && strip(v.path) === strip(worktreePath));
  if (!view) return null;
  const { text, stopCloud, continueHere } = cloudLeadBanner(view);
  return (
    <div className="cloud-lead-bar" role="status">
      <span>{text}</span>
      {stopCloud ? (
        <button type="button" className="plan-ready-btn" title="Stops the turns in your cloud and brings the work back" onClick={() => void window.sideboard.moveHereNow(view.path)}>
          Stop cloud and bring it back
        </button>
      ) : null}
      {continueHere ? (
        <button type="button" className="plan-ready-btn" title="Goes on here without waiting for your cloud. If it did work, both histories are kept" onClick={() => void window.sideboard.keepWorkingHere(view.path)}>
          Continue without cloud work
        </button>
      ) : null}
      {view.pending || view.state === 'returned' ? <ReturnActions view={view} /> : null}
    </div>
  );
}
