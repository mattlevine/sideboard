import { useEffect, useState } from 'react';
import type {
  OptionalServiceCliStatus,
  OptionalServiceId,
  OptionalServiceSpec,
  PublicAppSettings,
} from '@sideboard-ai/core';
import { useCloudStatus } from '../lib/cloud-status';
import { errorText } from '../lib/ipc-error';
import { OPTIONAL_SERVICES, optionalConnected, optionalViewerName } from '../lib/optional-services';
import { CloudConnectionLine } from './CloudConnectionShare';
import { McpServersSettings } from './McpServersSettings';

type Draft = { token: string; show: boolean; open: boolean };
const EMPTY_DRAFT: Draft = { token: '', show: false, open: false };

export function ConnectorsSettings({
  settings,
  applySettings,
  busy,
  setError,
}: {
  settings: PublicAppSettings;
  applySettings: (next: PublicAppSettings) => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setError: (error: string | null) => void;
}) {
  const [drafts, setDrafts] = useState<Record<OptionalServiceId, Draft>>({
    vercel: EMPTY_DRAFT,
    supabase: EMPTY_DRAFT,
  });
  const [optionalBusy, setOptionalBusy] = useState<OptionalServiceId | null>(null);
  const [cliStatus, setCliStatus] = useState<
    Partial<Record<OptionalServiceId, OptionalServiceCliStatus>>
  >({});
  const [cliBusy, setCliBusy] = useState<OptionalServiceId | null>(null);
  const [cliNote, setCliNote] = useState<Partial<Record<OptionalServiceId, string>>>({});

  const cloud = useCloudStatus();

  const patchDraft = (id: OptionalServiceId, patch: Partial<Draft>) =>
    setDrafts((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));

  async function refreshCliStatus() {
    if (typeof window.sideboard.detectOptionalServiceClis !== 'function') return;
    try {
      const list = await window.sideboard.detectOptionalServiceClis();
      const next: Partial<Record<OptionalServiceId, OptionalServiceCliStatus>> = {};
      for (const row of list) next[row.id] = row;
      setCliStatus(next);
    } catch {
      // Keep the last known PATH status.
    }
  }

  useEffect(() => {
    void refreshCliStatus();
  }, []);

  async function run(id: OptionalServiceId, work: () => Promise<PublicAppSettings>) {
    setOptionalBusy(id);
    setError(null);
    try {
      applySettings(await work());
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setOptionalBusy(null);
    }
  }

  async function connectOptional(spec: OptionalServiceSpec) {
    const token = drafts[spec.id].token.trim();
    if (!token) return;
    const ok = await run(spec.id, () =>
      window.sideboard.connectOptionalService({ id: spec.id, token }),
    );
    if (ok) patchDraft(spec.id, { token: '', open: false });
  }

  async function installCli(id: OptionalServiceId) {
    setCliBusy(id);
    setError(null);
    try {
      const result = await window.sideboard.installOptionalServiceCli(id);
      setCliNote((prev) => ({ ...prev, [id]: result.message }));
      if (!result.ok) setError(result.message);
      await refreshCliStatus();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setCliBusy(null);
    }
  }

  return (
    <div className="settings-body">
      <p className="settings-lead">
        Optional project services. Slack lives under Remote. Vercel and Supabase reach agents
        through their official CLIs, with tokens stored here. Install CLI appears when{' '}
        <code>vercel</code> or <code>supabase</code> is missing — not on Connect. Any other
        service (PostHog, Sentry, …) goes under MCP servers below.
      </p>

      <div className="settings-optional-list">
        {OPTIONAL_SERVICES.map((spec) => {
          const connected = optionalConnected(spec.id, settings.integrations);
          const viewer = optionalViewerName(spec.id, settings.integrations);
          const draft = drafts[spec.id];
          const checking = optionalBusy === spec.id;
          const cli = cliStatus[spec.id];
          const showInstall = Boolean(cli && !cli.installed);
          const installing = cliBusy === spec.id;
          const cliLabel = cli ? (cli.installed ? 'CLI ready' : 'CLI missing') : null;
          return (
            <div
              key={spec.id}
              className="settings-section settings-section-card settings-optional-row"
            >
              <div className="settings-toggle-row">
                <div>
                  <div className="settings-section-title">{spec.label}</div>
                  <p className="settings-hint">{spec.hint}</p>
                  {connected ? (
                    <p className="settings-status-text" style={{ marginTop: 8 }}>
                      <span
                        className="settings-dot ok"
                        style={{ display: 'inline-block', marginRight: 8 }}
                      />
                      {['Connected', viewer, cliLabel].filter(Boolean).join(' · ')}
                    </p>
                  ) : (
                    <p className="settings-hint" style={{ marginTop: 8 }}>
                      {['Off', cliLabel].filter(Boolean).join(' · ')}
                    </p>
                  )}
                </div>
                <div className="row" style={{ gap: 8, margin: 0 }}>
                  {connected ? (
                    <button
                      type="button"
                      disabled={busy || checking}
                      onClick={() =>
                        void run(spec.id, () => window.sideboard.disconnectOptionalService(spec.id))
                      }
                    >
                      Disconnect
                    </button>
                  ) : (
                    <button
                      type="button"
                      className={draft.open ? '' : 'primary'}
                      disabled={busy || checking}
                      onClick={() =>
                        patchDraft(spec.id, {
                          open: !draft.open,
                          token: draft.open ? '' : draft.token,
                        })
                      }
                    >
                      {draft.open ? 'Cancel' : 'Connect'}
                    </button>
                  )}
                  {showInstall ? (
                    <button
                      type="button"
                      disabled={busy || checking || cliBusy != null}
                      onClick={() => void installCli(spec.id)}
                    >
                      {installing ? 'Installing…' : 'Install CLI'}
                    </button>
                  ) : null}
                </div>
              </div>
              {connected ? <CloudConnectionLine service={spec.id} share={cloud?.connections?.rows[spec.id]} /> : null}
              {!connected && draft.open ? (
                <div className="row" style={{ gap: 8, marginTop: 12 }}>
                  <input
                    type={draft.show ? 'text' : 'password'}
                    value={draft.token}
                    onChange={(e) => patchDraft(spec.id, { token: e.target.value })}
                    placeholder={spec.tokenPlaceholder}
                    style={{ flex: 1 }}
                    autoComplete="off"
                  />
                  <button
                    type="button"
                    className="settings-inline-btn"
                    onClick={() => patchDraft(spec.id, { show: !draft.show })}
                  >
                    {draft.show ? 'Hide' : 'Show'}
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || checking || !draft.token.trim()}
                    onClick={() => void connectOptional(spec)}
                  >
                    {checking ? 'Checking…' : 'Save'}
                  </button>
                  <button
                    type="button"
                    className="settings-inline-btn"
                    onClick={() => {
                      void window.sideboard.openExternal(spec.tokenDocs);
                    }}
                  >
                    Create token
                  </button>
                </div>
              ) : null}
              {cliNote[spec.id] ? (
                <p className="settings-hint" style={{ marginTop: 8 }}>
                  {cliNote[spec.id]}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>

      <McpServersSettings setError={setError} />
    </div>
  );
}
