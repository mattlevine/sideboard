import { useEffect, useState } from 'react';
import type { McpServerInput, McpServerRecord, Workspace } from '@sideboard-ai/core';
import { errorText } from '../lib/ipc-error';
import { mcpSignInLabel, mcpStatusLabel, repoKey } from '../lib/mcp-server-args';
import { applyMcpServers, useMcpServers } from '../lib/mcp-servers-status';
import { McpServerEditor } from './McpServerEditor';
import { useCloudStatus } from '../lib/cloud-status';
import { CloudMcpShareLine, ONE_SIGN_IN_HINT } from './CloudMcpShare';
import '../styles/connectors.css';

/**
 * OAuth sign-in for one remote server: Connect opens the system browser and
 * resolves once signed in; Cancel stops waiting. Settings and Needs you share it.
 */
function useMcpConnect(setError: (error: string | null) => void) {
  const [connecting, setConnecting] = useState<Set<string>>(new Set());
  const connect = async (id: string) => {
    setConnecting((prev) => new Set(prev).add(id));
    setError(null);
    try {
      applyMcpServers(await window.sideboard.connectMcpServer(id));
    } catch (err) {
      const text = errorText(err);
      if (!/sign-in cancelled/i.test(text)) setError(text);
    } finally {
      setConnecting((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };
  const cancel = (id: string) => void window.sideboard.cancelMcpServerConnect(id);
  return { connecting, connect, cancel };
}

/** Remote servers whose sign-in failed, above the Needs you inbox, each with Reconnect. */
export function NeedsYouMcpSignIns({ servers }: { servers: McpServerRecord[] }) {
  const [error, setError] = useState<string | null>(null);
  const { connecting, connect, cancel } = useMcpConnect(setError);
  const cloud = useCloudStatus();
  if (servers.length === 0) return null;
  return (
    <section className="needs-you-connectors" aria-label="MCP servers that need sign-in">
      {servers.map((s) => (
        <div key={s.id} className="connector-request">
          <div className="connector-request-text">
            <div>
              <strong>{s.name}</strong> needs sign-in
            </div>
            <div className="settings-hint">
              Agents cannot use this MCP server until you reconnect.
              {s.oauth?.error ? ` ${s.oauth.error}` : ''}
              {cloud?.mcpShare?.servers[s.id]?.oneSignIn ? ` ${ONE_SIGN_IN_HINT}` : ''}
            </div>
            {error ? <div className="settings-error">{error}</div> : null}
          </div>
          <div className="connector-request-actions">
            {connecting.has(s.id) ? (
              <button type="button" onClick={() => cancel(s.id)}>
                Cancel
              </button>
            ) : null}
            <button type="button" className="primary" disabled={connecting.has(s.id)} onClick={() => void connect(s.id)}>
              {connecting.has(s.id) ? 'Waiting for the browser…' : 'Reconnect'}
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}

/**
 * Settings → Connectors → MCP servers: register once, every workspace agent
 * of an allowed project gets it next to Sideboard's own MCP.
 */
export function McpServersSettings({ setError }: { setError: (error: string | null) => void }) {
  const servers = useMcpServers();
  const cloud = useCloudStatus();
  const { connecting, connect, cancel } = useMcpConnect(setError);
  const [projects, setProjects] = useState<Workspace[]>([]);
  const [editing, setEditing] = useState<McpServerRecord | 'new' | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState<Set<string>>(new Set());
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  useEffect(() => {
    void window.sideboard.listWorkspaces().then(setProjects).catch(() => {});
  }, []);

  async function act(work: () => Promise<McpServerRecord[]>): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      applyMcpServers(await work());
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function save(input: McpServerInput) {
    if (await act(() => window.sideboard.saveMcpServer(input))) setEditing(null);
  }

  async function test(id: string) {
    setTesting((prev) => new Set(prev).add(id));
    setError(null);
    try {
      applyMcpServers(await window.sideboard.testMcpServer(id));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setTesting((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }

  const scopeLabel = ({ scope }: McpServerRecord) => {
    if (scope.kind === 'all') return 'All projects';
    const project = projects.find((p) => repoKey(p.path) === scope.repo);
    return `This project only · ${project?.name ?? 'not registered'}`;
  };

  return (
    <div className="settings-section" style={{ borderBottom: 'none', marginTop: 8 }}>
      <div className="settings-toggle-row">
        <div>
          <div className="settings-section-title">MCP servers</div>
          <p className="settings-hint">
            Register a server once. Every agent Sideboard starts in a workspace (Claude Code,
            Codex, Cursor, OpenCode) gets the servers its project allows, next to Sideboard&apos;s
            own MCP. Lead chats see them with <code>list_mcp_servers</code>. Remote servers sign
            in with Connect; agents reach them through Sideboard and never get the token.
          </p>
        </div>
        {editing ? null : (
          <button
            type="button"
            className="primary"
            style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
            disabled={busy}
            onClick={() => setEditing('new')}
          >
            Add server
          </button>
        )}
      </div>

      {editing ? (
        <McpServerEditor
          key={editing === 'new' ? 'new' : editing.id}
          server={editing === 'new' ? null : editing}
          projects={projects}
          busy={busy}
          cloud={Boolean(cloud?.configured)}
          onSave={(input) => void save(input)}
          onCancel={() => setEditing(null)}
        />
      ) : null}

      {servers.length === 0 && !editing ? (
        <div className="settings-empty">No MCP servers yet.</div>
      ) : null}

      {servers.map((s) => {
        const isTesting = testing.has(s.id);
        const isConnecting = connecting.has(s.id);
        const state = s.status?.state;
        const remote = s.transport === 'http';
        return (
          <div key={s.id} className="settings-section settings-section-card settings-optional-row">
            <div className="settings-toggle-row">
              <div style={{ minWidth: 0 }}>
                <div className="settings-section-title">
                  <code>{s.name}</code>
                </div>
                <p className="settings-hint">
                  {[
                    s.transport === 'stdio' ? 'Local (stdio)' : 'Remote (HTTP)',
                    scopeLabel(s),
                    s.enabled ? null : 'Off',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
                <p className="settings-status-text" style={{ marginTop: 8 }}>
                  {state === 'connected' ? (
                    <span className="settings-dot ok" style={{ display: 'inline-block', marginRight: 8 }} />
                  ) : null}
                  {isTesting ? 'Testing…' : s.status ? `Last test: ${mcpStatusLabel(s.status)}` : 'Not tested'}
                </p>
                {!isTesting && s.status?.error && state !== 'connected' ? (
                  <p className="settings-error" style={{ marginTop: 4 }}>
                    {s.status.error}
                  </p>
                ) : null}
                {remote ? (
                  <p className="settings-status-text" style={{ marginTop: 4 }}>
                    {s.oauth?.state === 'connected' ? (
                      <span className="settings-dot ok" style={{ display: 'inline-block', marginRight: 8 }} />
                    ) : null}
                    {isConnecting ? 'Waiting for the browser…' : mcpSignInLabel(s.oauth)}
                  </p>
                ) : null}
                {cloud?.mcpShare?.servers[s.id] || s.macOnly ? <CloudMcpShareLine server={s} share={cloud?.mcpShare?.servers[s.id]} /> : null}
              </div>
              <div className="row" style={{ gap: 8, margin: 0, flexShrink: 0 }}>
                {remote && isConnecting ? (
                  <button type="button" onClick={() => cancel(s.id)}>
                    Cancel
                  </button>
                ) : null}
                {remote && s.oauth?.state === 'connected' && !isConnecting ? (
                  <button type="button" disabled={busy} onClick={() => void act(() => window.sideboard.disconnectMcpServer(s.id))}>
                    Disconnect
                  </button>
                ) : remote ? (
                  <button
                    type="button"
                    className={s.oauth?.state === 'needs-auth' || state === 'needs-auth' ? 'primary' : undefined}
                    disabled={busy || isConnecting}
                    onClick={() => void connect(s.id)}
                  >
                    {s.oauth ? 'Reconnect' : 'Connect'}
                  </button>
                ) : null}
                <button type="button" disabled={busy || isTesting} onClick={() => void test(s.id)}>
                  {isTesting ? 'Testing…' : 'Test'}
                </button>
                <button type="button" disabled={busy || editing != null} onClick={() => setEditing(s)}>
                  Edit
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (confirmRemove !== s.id) {
                      setConfirmRemove(s.id);
                      return;
                    }
                    setConfirmRemove(null);
                    void act(() => window.sideboard.removeMcpServer(s.id));
                  }}
                  onBlur={() => setConfirmRemove((cur) => (cur === s.id ? null : cur))}
                >
                  {confirmRemove === s.id ? 'Confirm remove' : 'Remove'}
                </button>
                <button
                  type="button"
                  className={`settings-switch${s.enabled ? ' on' : ''}`}
                  role="switch"
                  aria-checked={s.enabled}
                  aria-label={`${s.name} enabled`}
                  disabled={busy}
                  onClick={() => void act(() => window.sideboard.setMcpServerEnabled(s.id, !s.enabled))}
                >
                  <span className="settings-switch-knob" />
                </button>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
