type View = { path: string; release?: boolean; pending?: boolean };

/**
 * What the person can do about work coming back from their cloud
 * (docs/system/self-hosted-cloud.md §25.3, F11). One that holds the whole
 * return back can only be released.
 */
export function ReturnActions({ view }: { view: View }) {
  return (
    <>
      {view.release ? (
        <button type="button" className="plan-ready-btn" onClick={() => void window.sideboard.releaseReturned(view.path)}>
          Release
        </button>
      ) : null}
      {view.pending ? null : (
        <button type="button" className="plan-ready-btn" onClick={() => void window.sideboard.dismissReturned(view.path)}>
          {view.release ? 'Keep mine' : 'Dismiss'}
        </button>
      )}
    </>
  );
}
