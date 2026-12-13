import { useEffect, useState } from 'react';
import type { ConnectorEdgeStatus, ConnectorPendingView, PublicAppSettings } from '@sideboard-ai/core';
import { relativeAge } from '../lib/chat-preview-model';
import { connectorAccessLabel, useConnectorStatus } from '../lib/connector-status';
import '../styles/connectors.css';

const DEFAULT_PORT = 8790;

/** Approve / Deny for one assistant sign-in. Needs you uses the same row. */
export function ConnectorRequestRow({ pending, compact = false }: { pending: ConnectorPendingView; compact?: boolean }) {
  const [deciding, setDeciding] = useState<'approve' | 'deny' | null>(null);
  const decide = (action: 'approve' | 'deny') => {
    setDeciding(action);
    const call = action === 'approve' ? window.sideboard.approveConnector : window.sideboard.denyConnector;
    void call(pending.code).finally(() => setDeciding(null));
  };
  return (
    <div className="connector-request">
      <div className="connector-request-text">
        <div>
          <strong>{pending.clientName}</strong>
          {pending.verified ? null : <span className="settings-hint"> (name not verified)</span>} wants to use
          Sideboard on this Mac
        </div>
        <div className="settings-hint">
          Code <span className="connector-code">{pending.code}</span> · returns to {pending.redirectHost}
          {compact ? null : <> · {connectorAccessLabel(pending.scopes)}</>}
        </div>
        <div className="settings-hint">Approve only if this code matches the page you just opened.</div>
      </div>
      <div className="connector-request-actions">
        <button type="button" disabled={deciding !== null} onClick={() => decide('deny')}>
          {deciding === 'deny' ? 'Denying…' : 'Deny'}
        </button>
        <button type="button" className="primary" disabled={deciding !== null} onClick={() => decide('approve')}>
          {deciding === 'approve' ? 'Approving…' : 'Approve'}
        </button>
      </div>
    </div>
  );
}

/** Assistant sign-ins above the Needs you inbox: a browser page is waiting on each, so they do not wait in the list. */
export function NeedsYouConnectors({ pending }: { pending: ConnectorPendingView[] }) {
  if (pending.length === 0) return null;
  return (
    <section className="needs-you-connectors" aria-label="Assistants asking for access">
      {pending.map((p) => (
        <ConnectorRequestRow key={p.code} pending={p} compact />
      ))}
    </section>
  );
}

const EDGE_STATE_TEXT: Record<ConnectorEdgeStatus['state'], string> = {
  off: 'Off',
  starting: 'Starting…',
  certificate: 'Getting a certificate for this Mac…',
  connecting: 'Connecting to the relay…',
  connected: 'Reachable at this address',
  error: 'Not reachable',
};

/** A read-only address with Copy. */
function AddressField({ url, label }: { url: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="settings-key-row" style={{ marginTop: 8 }}>
      <input readOnly value={url} aria-label={label} onFocus={(event) => event.currentTarget.select()} style={{ flex: 1 }} />
      <button
        type="button"
        onClick={() => {
          void navigator.clipboard.writeText(url).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          });
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

export function AssistantsSettings({
  settings,
  applySettings,
  busy,
  setBusy,
  setError,
}: {
  settings: PublicAppSettings;
  applySettings: (next: PublicAppSettings) => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setError: (error: string | null) => void;
}) {
  const status = useConnectorStatus();
  const enabled = settings.integrations.mcpHttpEnabled === true;
  const port = settings.integrations.mcpHttpPort ?? DEFAULT_PORT;
  const [portDraft, setPortDraft] = useState(String(port));
  const [revoking, setRevoking] = useState<string | null>(null);

  useEffect(() => setPortDraft(String(port)), [port]);

  const edgeOn = settings.integrations.mcpEdgeEnabled === true;

  const save = async (patch: { mcpHttpEnabled?: boolean; mcpHttpPort?: number | null; mcpEdgeEnabled?: boolean }) => {
    setBusy(true);
    setError(null);
    try {
      applySettings(await window.sideboard.updateIntegrationsSettings(patch));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const draftPort = Number(portDraft);
  const portValid = Number.isInteger(draftPort) && draftPort >= 1024 && draftPort <= 65535;
  const url = status.mcpUrl ?? `http://127.0.0.1:${port}/mcp`;
  const statusText =
    status.state === 'listening'
      ? 'Listening on this Mac'
      : status.state === 'starting'
        ? 'Starting…'
        : status.state === 'error'
          ? 'Not running'
          : 'Off';

  return (
    <div className="settings-section settings-section-card">
      <div className="settings-toggle-row">
        <div>
          <div className="settings-section-title">Assistants</div>
          <p className="settings-hint">
            Let Claude Code and other apps that connect to MCP over HTTP use Sideboard: see the board and chats,
            start workspaces, and steer agents. Merging stays here. Each app asks once, and you approve its code
            under Needs you.
          </p>
        </div>
        <button
          type="button"
          className={`settings-switch${enabled ? ' on' : ''}`}
          role="switch"
          aria-checked={enabled}
          aria-label="Serve MCP over HTTP"
          disabled={busy}
          onClick={() => void save({ mcpHttpEnabled: !enabled })}
        >
          <span className="settings-switch-knob" />
        </button>
      </div>

      {enabled ? (
        <>
          <p className="settings-status-text" style={{ marginTop: 10 }}>
            <span
              className={`settings-dot ${status.state === 'listening' ? 'ok' : ''}`}
              style={{ display: 'inline-block', marginRight: 8 }}
            />
            {statusText}
          </p>
          {status.error ? <p className="settings-hint">{status.error}</p> : null}
          <AddressField url={url} label="MCP address on this Mac" />
          <p className="settings-hint">
            Only apps on this Mac can reach this address. Claude Code: <code>claude mcp add --transport http sideboard {url}</code>.
          </p>
          <div className="settings-key-row" style={{ marginTop: 8 }}>
            <label className="settings-hint" htmlFor="mcp-http-port">
              Port
            </label>
            <input
              id="mcp-http-port"
              inputMode="numeric"
              value={portDraft}
              onChange={(event) => setPortDraft(event.target.value.replace(/[^0-9]/g, ''))}
              style={{ width: 90, flex: 'none' }}
            />
            <button
              type="button"
              disabled={busy || !portValid || draftPort === port}
              onClick={() => void save({ mcpHttpPort: draftPort === DEFAULT_PORT ? null : draftPort })}
            >
              Save
            </button>
            {portDraft && !portValid ? <span className="settings-hint">1024–65535</span> : null}
          </div>

          <div className="settings-toggle-row" style={{ marginTop: 16 }}>
            <div>
              <div className="settings-section-title">Public address</div>
              <p className="settings-hint">
                For claude.ai, Claude Duet, ChatGPT, and other cloud assistants. Sideboard’s relay passes the encrypted
                connection to this Mac and cannot read it: the certificate’s key stays here. Works while this Mac is
                awake. Uses the account under Phone sign-in.
              </p>
            </div>
            <button
              type="button"
              className={`settings-switch${edgeOn ? ' on' : ''}`}
              role="switch"
              aria-checked={edgeOn}
              aria-label="Public address"
              disabled={busy}
              onClick={() => void save({ mcpEdgeEnabled: !edgeOn })}
            >
              <span className="settings-switch-knob" />
            </button>
          </div>
          {edgeOn ? (
            <>
              <p className="settings-status-text" style={{ marginTop: 8 }}>
                <span
                  className={`settings-dot ${status.edge.state === 'connected' ? 'ok' : ''}`}
                  style={{ display: 'inline-block', marginRight: 8 }}
                />
                {EDGE_STATE_TEXT[status.edge.state]}
              </p>
              {status.edge.error ? <p className="settings-hint">{status.edge.error}</p> : null}
              {status.edge.url ? (
                <>
                  <AddressField url={status.edge.url} label="Public MCP address" />
                  <p className="settings-hint">
                    In claude.ai: Settings → Connectors → Add custom connector, then paste this address. ChatGPT: add it as a custom MCP server.
                  </p>
                </>
              ) : null}
            </>
          ) : null}
        </>
      ) : null}

      {status.pending.length > 0 ? (
        <div className="settings-mac-list" style={{ marginTop: 12 }}>
          {status.pending.map((pending) => (
            <ConnectorRequestRow key={pending.code} pending={pending} />
          ))}
        </div>
      ) : null}

      {status.grants.length > 0 ? (
        <>
          <div className="settings-section-title" style={{ marginTop: 14 }}>
            Connected
          </div>
          <div className="settings-mac-list">
            {status.grants.map((grant) => (
              <div key={grant.id} className="settings-mac-row">
                <span>
                  {grant.clientName}
                  {grant.verified ? null : <span className="settings-hint"> (name not verified)</span>}
                  <span className="settings-hint">
                    {' '}
                    · {grant.redirectHost} · {connectorAccessLabel(grant.scopes)} ·{' '}
                    {grant.lastUsedAt
                      ? `used ${relativeAge(new Date(grant.lastUsedAt).toISOString(), Date.now())}`
                      : 'not used yet'}
                  </span>
                </span>
                <button
                  type="button"
                  disabled={revoking !== null}
                  onClick={() => {
                    setRevoking(grant.id);
                    void window.sideboard.revokeConnector(grant.id).finally(() => setRevoking(null));
                  }}
                >
                  {revoking === grant.id ? 'Revoking…' : 'Revoke'}
                </button>
              </div>
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}
