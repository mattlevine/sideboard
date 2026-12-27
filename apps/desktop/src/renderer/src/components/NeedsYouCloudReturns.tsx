import type { MacCloudStatus } from '@sideboard-ai/core';
import { returnsToLookAt } from '../lib/cloud-status';
import { ReturnActions } from './ReturnActions';
import '../styles/connectors.css';

const folder = (path: string) => path.replace(/\/+$/, '').split('/').pop() ?? path;

/**
 * Work that came back from the cloud with something to look at, or that waits
 * for a release before it can (docs/system/self-hosted-cloud.md §25.3, F11).
 */
export function NeedsYouCloudReturns({ status }: { status: MacCloudStatus | null }) {
  const views = returnsToLookAt(status);
  if (views.length === 0) return null;
  return (
    <section className="needs-you-connectors" aria-label="Work back from your cloud">
      {views.map((view) => (
        <div key={view.path} className="connector-request">
          <div className="connector-request-text">
            <div>
              <strong>{folder(view.path)}</strong>
            </div>
            <div className="settings-hint">{view.note}</div>
            {view.paths?.length ? <div className="settings-hint">{view.paths.join(', ')}</div> : null}
          </div>
          <div className="connector-request-actions">
            <ReturnActions view={view} />
          </div>
        </div>
      ))}
    </section>
  );
}
