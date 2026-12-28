import { useCallback, useEffect, useState } from 'react';
import type { IpcApi } from '@sideboard-ai/core';
import { useCloudStatus } from '../lib/cloud-status';

type View = Awaited<ReturnType<IpcApi['getCloudGithubApp']>>;

/**
 * Settings → Cloud → GitHub (docs/system/self-hosted-cloud.md §2.5, S4). Cloud
 * agents reach GitHub through GitHub Apps the person owns, one per owner of
 * repos, because a private app installs only on the account that owns it.
 * Create opens GitHub's page (one button there), then GitHub asks which
 * repositories to install it on. Each app's private key is made for the cloud
 * host and stays there; no GitHub token from this Mac goes to the cloud.
 */
export function CloudGithubApp() {
  const status = useCloudStatus();
  const [view, setView] = useState<View | undefined>(undefined);
  const [owner, setOwner] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const reload = useCallback(() => void window.sideboard.getCloudGithubApp().then(setView), []);
  useEffect(reload, [reload, status?.online, status?.hold]);
  if (view === undefined) return null;
  const run = (action: Promise<{ ok: boolean; message: string }>) => {
    setBusy(true);
    setConfirming(null);
    void action
      .then((r) => setMessage(r.message))
      .finally(() => {
        setBusy(false);
        reload();
      });
  };
  const create = (name: string) => run(window.sideboard.createCloudGithubApp(name || undefined));
  const open = (url: string) => void window.sideboard.openExternal(url);
  const card = (body: React.ReactNode) => (
    <div className="settings-section settings-section-card">
      <div className="settings-section-title">GitHub</div>
      {body}
      {message ? <p className="settings-hint">{message}</p> : null}
    </div>
  );
  if (view === null) return card(<p className="settings-hint">Your cloud host is not connected. GitHub Apps are set up once it is online.</p>);
  if (!view.supported) return card(<p className="settings-hint">Your cloud host is from an older release. Run sideboard cloud upgrade to update it.</p>);
  // Several repos of one owner share one button.
  const needed = new Set<string>();
  return card(
    <>
      <p className="settings-hint">
        Cloud agents push and open pull requests through GitHub Apps that you own, one for your account and one for each organization. Each reaches only the workspace’s repository, for one hour at a time, and a merge waits for your approval in Needs you. Protect your default branch on GitHub as well.
      </p>
      {view.missing.map((gap) => {
        const first = !needed.has(gap.owner.toLowerCase());
        needed.add(gap.owner.toLowerCase());
        return (
          <div key={gap.repo} className="settings-mac-row">
            <span>{gap.reason === 'no-app' ? `${gap.repo} has no GitHub App` : `GitHub last said the app for ${gap.owner} is not installed on ${gap.repo}`}</span>
            {!first ? null : gap.installUrl ? (
              <button type="button" onClick={() => open(gap.installUrl!)}>
                Install it
              </button>
            ) : (
              <button type="button" className="primary" disabled={busy} onClick={() => create(gap.owner)}>
                Create for {gap.owner}
              </button>
            )}
          </div>
        );
      })}
      {view.apps.map((app) => (
        <div key={app.appId} className="settings-mac-row">
          <span>
            {app.owner}: {app.name}
            {confirming === app.owner ? <span className="settings-hint"> Agents lose GitHub access to {app.owner}. Delete the app itself on GitHub.</span> : null}
          </span>
          <span className="settings-actions">
            <button type="button" onClick={() => open(app.installUrl)}>
              Choose repositories
            </button>
            <button type="button" disabled={busy} onClick={() => (confirming === app.owner ? run(window.sideboard.removeCloudGithubApp(app.owner)) : setConfirming(app.owner))}>
              {confirming === app.owner ? 'Remove it' : 'Remove'}
            </button>
          </span>
        </div>
      ))}
      <p className="settings-hint">On GitHub, press Create GitHub App, then choose the repositories your cloud works on. An organization needs someone allowed to create apps in it.</p>
      <div className="settings-mac-row">
        <input type="text" placeholder="Organization (blank for your account)" aria-label="GitHub account or organization" value={owner} disabled={busy} onChange={(e) => setOwner(e.target.value)} />
        <button type="button" className={view.apps.length ? undefined : 'primary'} disabled={busy} onClick={() => create(owner.trim())}>
          {busy ? 'Waiting for GitHub…' : 'Create GitHub App'}
        </button>
      </div>
    </>,
  );
}
