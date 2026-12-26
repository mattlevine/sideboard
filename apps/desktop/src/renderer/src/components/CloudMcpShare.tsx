import type { McpServerRecord, McpShare, MacCloudStatus } from '@sideboard-ai/core';
import { useMcpServers } from '../lib/mcp-servers-status';
import '../styles/connectors.css';

/**
 * MCP servers and the person's cloud (docs/system/self-hosted-cloud.md §23):
 * they are shared unless marked This Mac only. One line per server, used by
 * Settings → Connectors, the approval sheet, and the one-time notice.
 */

/** A server that ends one sign-in when another is made (§23.2): Reconnect keeps it on this Mac. */
export const ONE_SIGN_IN_HINT = 'This server allows one sign-in at a time, and your cloud has it now. Reconnect brings it back to this Mac and takes it out of your cloud.';

/** One label per state the host reports, the same on Settings → Connectors and Settings → Cloud. */
export const CLOUD_OFF_LABEL = 'Off in your cloud';
export const CLOUD_SIGN_IN_LABEL = 'Needs sign-in for your cloud';

/** What a server's row says about the cloud. */
export function cloudShareText(share: McpShare | undefined): string {
  if (!share) return '';
  const because = share.reason ? ` · ${share.reason}` : '';
  switch (share.state) {
    case 'shared':
      return `Shared with your cloud${share.oneSignIn ? ' · it allows one sign-in at a time' : ''}`;
    case 'pending':
      return `Not sent to your cloud yet${because}`;
    case 'signing-in':
      return 'Waiting for the browser: your cloud’s own sign-in';
    case 'not-shared':
      return `Not shared yet${because}${share.oneSignIn ? ' Sharing it ends this Mac’s sign-in.' : ''}`;
    case 'mac-only':
      return `This Mac only${because}`;
    case 'off':
      return 'Off: not in your cloud';
    case 'off-in-cloud':
      return `${CLOUD_OFF_LABEL} · switched in Settings → Cloud`;
    case 'needs-sign-in':
      return `${CLOUD_SIGN_IN_LABEL}${because}${share.oneSignIn ? ' Signing in ends this Mac’s sign-in.' : ''}`;
  }
}

/** The state, with Share or Skip, and the This Mac only switch where the server could move. */
export function CloudMcpShareLine({ server, share }: { server: McpServerRecord; share: McpShare | undefined }) {
  const fixed = share?.fixed === true;
  const macOnly = server.macOnly === true;
  return (
    <div className="cloud-approve-row">
      <p className="settings-status-text" style={{ marginTop: 4 }}>
        {cloudShareText(share) || (macOnly ? 'This Mac only' : '')}
      </p>
      <div className="row" style={{ gap: 8, margin: 0 }}>
        {fixed ? null : (
          <label className="cloud-approve-item">
            <input type="checkbox" checked={macOnly} onChange={() => void window.sideboard.setMcpServerMacOnly(server.id, !macOnly)} />
            <span>This Mac only</span>
          </label>
        )}
        {share?.state === 'not-shared' ? (
          <button type="button" onClick={() => void window.sideboard.shareCloudMcp(server.id)}>
            Share
          </button>
        ) : null}
        {share?.state === 'needs-sign-in' ? (
          <button type="button" className="primary" onClick={() => void window.sideboard.shareCloudMcp(server.id)}>
            Sign in
          </button>
        ) : null}
        {share?.state === 'signing-in' ? (
          <button type="button" onClick={() => void window.sideboard.skipCloudMcpSignIn(server.id)}>
            Skip
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** `sheet`: before approval there is nothing to report or retry yet, only the switch and why one cannot move. */
function ShareList({ servers, status, sheet }: { servers: McpServerRecord[]; status: MacCloudStatus; sheet?: boolean }) {
  return (
    <div className="cloud-approve-items">
      {servers.map((s) => (
        <div key={s.id}>
          <div>
            <code>{s.name}</code>
            {s.oauth && !status.mcpShare.servers[s.id]?.fixed && !s.macOnly ? <span className="settings-hint"> · signs in again for your cloud</span> : null}
          </div>
          <CloudMcpShareLine server={s} share={!sheet || status.mcpShare.servers[s.id]?.fixed ? status.mcpShare.servers[s.id] : undefined} />
        </div>
      ))}
    </div>
  );
}

export const SHARED_BY_DEFAULT = 'MCP servers are shared with your cloud, including ones you connect later. Its agents use them without the keys or sign-ins reaching a workspace, and ask before a destructive call. Check This Mac only to keep one here.';

const HELD_UNTIL_GOT_IT = 'Servers you already had are not sent until you press Got it.';

/** The approval sheet's list: what goes with Approve, and the switches. */
export function CloudMcpApprovalList({ status }: { status: MacCloudStatus }) {
  const servers = useMcpServers().filter((s) => s.enabled);
  return (
    <div className="cloud-approve-items">
      <div className="settings-hint">{SHARED_BY_DEFAULT}</div>
      {servers.length > 0 && status.mcpShare ? <ShareList servers={servers} status={status} sheet /> : null}
    </div>
  );
}

/** Needs you: the one-time notice on a host approved before sharing was the default, and sign-ins waiting on the browser. */
export function NeedsYouCloudMcp({ status }: { status: MacCloudStatus | null }) {
  const share = status?.mcpShare;
  if (!status || !share || status.view.kind === 'approve') return null;
  return (
    <>
      <CloudMcpSignInCards status={status} />
      <CloudMcpCard status={status} />
    </>
  );
}

/** A server whose sign-in on the cloud host stopped working: one card each, with Sign in. */
function CloudMcpSignInCards({ status }: { status: MacCloudStatus }) {
  const shares = status.mcpShare.servers;
  const servers = useMcpServers().filter((s) => shares[s.id]?.state === 'needs-sign-in');
  if (servers.length === 0) return null;
  return (
    <section className="needs-you-connectors" aria-label="MCP servers that need sign-in for your cloud">
      {servers.map((s) => (
        <div key={s.id} className="connector-request">
          <div className="connector-request-text">
            <div>
              <strong>{s.name}</strong> needs sign-in for your cloud
            </div>
            <div className="settings-hint">
              Cloud agents cannot use this MCP server until you sign in again. {shares[s.id]?.reason}
              {shares[s.id]?.oneSignIn ? ' This server allows one sign-in at a time, so this ends this Mac’s sign-in.' : ''}
            </div>
          </div>
          <div className="connector-request-actions">
            <button type="button" className="primary" onClick={() => void window.sideboard.shareCloudMcp(s.id)}>
              Sign in
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}

/** Split out so the server list is only read once there is a cloud to show it for. */
function CloudMcpCard({ status }: { status: MacCloudStatus }) {
  const servers = useMcpServers().filter((s) => s.enabled);
  const share = status.mcpShare;
  const listed = share.notice ? servers : servers.filter((s) => share.servers[s.id]?.state === 'signing-in');
  if (listed.length === 0) return null;
  return (
    <section className="needs-you-connectors" aria-label="MCP servers in your cloud">
      <div className="connector-request cloud-approve">
        <div className="connector-request-text">
          <div>
            <strong>{share.notice ? 'Your MCP servers are shared with your cloud' : 'Signing in for your cloud'}</strong>
          </div>
          {share.notice ? <div className="settings-hint">{SHARED_BY_DEFAULT} {HELD_UNTIL_GOT_IT}</div> : null}
          <ShareList servers={listed} status={status} />
        </div>
        {share.notice ? (
          <div className="connector-request-actions">
            <button type="button" className="primary" onClick={() => void window.sideboard.ackCloudMcpNotice()}>
              Got it
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}
