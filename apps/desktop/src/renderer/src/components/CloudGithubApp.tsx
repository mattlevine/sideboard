import { useCallback, useEffect, useState } from 'react';
import type { IpcApi } from '@sideboard-ai/core';
import { useCloudStatus } from '../lib/cloud-status';

type View = Awaited<ReturnType<IpcApi['getCloudGithubApp']>>;

/**
 * Settings → Cloud → GitHub (docs/system/self-hosted-cloud.md §2.5, S4). Cloud
 * agents reach GitHub through the person's own GitHub App: Create opens
 * GitHub's page (one button there), then GitHub asks which repositories to
 * install it on. The app's private key is made for the cloud host and stays
 * there; no GitHub token from this Mac goes to the cloud.
 */
export function CloudGithubApp() {
  const status = useCloudStatus();
  const [view, setView] = useState<View | undefined>(undefined);
  const [organization, setOrganization] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const reload = useCallback(() => void window.sideboard.getCloudGithubApp().then(setView), []);
  useEffect(reload, [reload, status?.online, status?.hold]);
  if (view === undefined) return null;
  const run = (action: Promise<{ ok: boolean; message: string }>) => {
    setBusy(true);
    setConfirming(false);
    void action
      .then((r) => setMessage(r.message))
      .finally(() => {
        setBusy(false);
        reload();
      });
  };
  const card = (body: React.ReactNode) => (
    <div className="settings-section settings-section-card">
      <div className="settings-section-title">GitHub</div>
      {body}
      {message ? <p className="settings-hint">{message}</p> : null}
    </div>
  );
  if (view === null) return card(<p className="settings-hint">Your cloud host is not connected. The GitHub App is set up once it is online.</p>);
  if (!view.supported) return card(<p className="settings-hint">Your cloud host is from an older release. Run sideboard cloud deploy to update it.</p>);
  const app = view.app;
  if (!app) {
    return card(
      <>
        <p className="settings-hint">
          Cloud agents push and open pull requests through a GitHub App that you own. On GitHub, press Create GitHub App, then choose the repositories your cloud works on. Its key stays on your cloud host.
        </p>
        <div className="settings-mac-row">
          <input type="text" placeholder="Organization (blank for your account)" aria-label="GitHub organization" value={organization} disabled={busy} onChange={(e) => setOrganization(e.target.value)} />
          <button type="button" className="primary" disabled={busy} onClick={() => run(window.sideboard.createCloudGithubApp(organization.trim() || undefined))}>
            {busy ? 'Waiting for GitHub…' : 'Create GitHub App'}
          </button>
        </div>
      </>,
    );
  }
  return card(
    <>
      <p className="settings-hint">
        Cloud agents reach only their workspace’s repository, for one hour at a time. A merge waits for your approval in Needs you. Protect your default branch on GitHub as well.
      </p>
      <div className="settings-mac-row">
        <span>{app.name}</span>
        <button type="button" onClick={() => void window.sideboard.openExternal(app.installUrl)}>
          Choose repositories
        </button>
      </div>
      <div className="settings-mac-row">
        <span className="settings-hint">{confirming ? 'Cloud agents lose GitHub access until you create another. Delete the app itself on GitHub.' : 'Remove the key from your cloud host'}</span>
        <button type="button" disabled={busy} onClick={() => (confirming ? run(window.sideboard.removeCloudGithubApp()) : setConfirming(true))}>
          {confirming ? 'Remove it' : 'Remove'}
        </button>
      </div>
    </>,
  );
}
