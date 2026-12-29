import { useId } from 'react';
import { cloudLeadBanner } from '../lib/cloud-lead-banner';
import { useCloudStatus } from '../lib/cloud-status';
import { CloudOffIcon, CloudQueuedIcon } from './Icons';
import { ReturnActions } from './ReturnActions';

function useLeadView(worktreePath: string | null | undefined) {
  const strip = (p: string) => p.replace(/\/+$/, '');
  return useCloudStatus()?.lead?.find((v) => worktreePath && strip(v.path) === strip(worktreePath));
}

/**
 * Who leads this checkout, when it is not simply this Mac
 * (docs/system/self-hosted-cloud.md §25.3, F11).
 */
export function CloudLeadBar({ worktreePath }: { worktreePath: string | null | undefined }) {
  const view = useLeadView(worktreePath);
  if (!view) return null;
  const { text, stopCloud, continueHere, icon } = cloudLeadBanner(view);
  if (icon) return null;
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

/** A turn running here with something to say about the cloud and nothing to press: the reason is in the tooltip. */
export function CloudLeadIcon({ worktreePath }: { worktreePath: string | null | undefined }) {
  const view = useLeadView(worktreePath);
  const tip = useId();
  const banner = view ? cloudLeadBanner(view) : null;
  if (!banner?.icon) return null;
  return (
    <button type="button" className="cloud-lead-icon" aria-label={banner.icon === 'queued' ? 'Queued for cloud takeover' : 'No cloud takeover'} aria-describedby={tip} onMouseDown={(e) => e.preventDefault()}>
      {banner.icon === 'queued' ? <CloudQueuedIcon /> : <CloudOffIcon />}
      <span id={tip} className="cloud-lead-tip" role="tooltip">
        {banner.text}
      </span>
    </button>
  );
}
