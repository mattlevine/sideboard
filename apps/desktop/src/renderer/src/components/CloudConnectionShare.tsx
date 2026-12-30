import type { MacCloudStatus, McpShare, OptionalServiceId } from '@sideboard-ai/core';
import { OPTIONAL_SERVICES } from '../lib/optional-services';
import { cloudShareText } from './CloudMcpShare';
import '../styles/connectors.css';

/**
 * The connected Vercel and Supabase tokens and the person's cloud
 * (docs/system/self-hosted-cloud.md §28): shared unless marked This Mac only.
 * One line per connection, used by its Settings → Connectors card, the
 * approval sheet, and the one-time notice. Nothing shows until the cloud host
 * takes connections.
 */

export const CONNECTIONS_SHARED =
  'Connections are shared with your cloud, including ones you connect later. Your cloud host holds the token and does not give it to a workspace, and copies of it in env files and Settings → Environment are left out. Check This Mac only to keep one here.';

const HELD_UNTIL_GOT_IT = 'Connections you already had are not sent until you press Got it.';

/** `sheet`: before approval there is nothing to report yet, only the switch and why one cannot move. */
export function CloudConnectionLine({ service, share, sheet }: { service: OptionalServiceId; share: McpShare | undefined; sheet?: boolean }) {
  if (!share) return null;
  // A checked This Mac only already says so; the line is for what the box cannot say.
  const said = share.state === 'mac-only' && !share.reason;
  return (
    <div className="cloud-approve-row">
      {!said && (!sheet || share.fixed) ? (
        <p className="settings-status-text" style={{ marginTop: 4 }}>
          {cloudShareText(share)}
        </p>
      ) : null}
      <div className="row" style={{ gap: 8, margin: 0 }}>
        {share.fixed ? null : (
          <label className="cloud-approve-item">
            <input type="checkbox" checked={share.state === 'mac-only'} onChange={() => void window.sideboard.setCloudConnectionMacOnly(service, share.state !== 'mac-only')} />
            <span>This Mac only</span>
          </label>
        )}
        {share.state === 'not-shared' ? (
          <button type="button" onClick={() => void window.sideboard.shareCloudConnection(service)}>
            Share
          </button>
        ) : null}
      </div>
    </div>
  );
}

const connections = (status: MacCloudStatus) => OPTIONAL_SERVICES.filter((s) => status.connections?.rows[s.id]);

function List({ status, sheet }: { status: MacCloudStatus; sheet?: boolean }) {
  return (
    <div className="cloud-approve-items">
      {connections(status).map((s) => (
        <div key={s.id}>
          <div>{s.label}</div>
          <CloudConnectionLine service={s.id} share={status.connections.rows[s.id]} sheet={sheet} />
        </div>
      ))}
    </div>
  );
}

/** The approval sheet's list: what goes with Approve, and the switches. */
export function CloudConnectionApprovalList({ status }: { status: MacCloudStatus }) {
  if (connections(status).length === 0) return null;
  return (
    <div className="cloud-approve-items">
      <div className="settings-hint">{CONNECTIONS_SHARED}</div>
      <List status={status} sheet />
    </div>
  );
}

/** Needs you: the one-time notice on a host approved before connections were shared. */
export function NeedsYouCloudConnections({ status }: { status: MacCloudStatus | null }) {
  if (!status?.connections?.notice || status.view.kind === 'approve') return null;
  const names = connections(status).map((s) => s.label);
  return (
    <section className="needs-you-connectors" aria-label="Connections in your cloud">
      <div className="connector-request cloud-approve">
        <div className="connector-request-text">
          <div>
            <strong>
              Your {names.join(' and ')} {names.length === 1 ? 'connection is' : 'connections are'} shared with your cloud
            </strong>
          </div>
          <div className="settings-hint">
            {CONNECTIONS_SHARED} {HELD_UNTIL_GOT_IT}
          </div>
          <List status={status} />
        </div>
        <div className="connector-request-actions">
          <button type="button" className="primary" onClick={() => void window.sideboard.ackCloudConnectionsNotice()}>
            Got it
          </button>
        </div>
      </div>
    </section>
  );
}
