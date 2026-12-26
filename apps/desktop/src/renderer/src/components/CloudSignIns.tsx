import { useCallback, useEffect, useState } from 'react';
import type { CloudSignIns as View } from '@sideboard-ai/core';
import { useCloudStatus } from '../lib/cloud-status';

/** Anthropic's page on `claude setup-token`. */
export const CLAUDE_SETUP_TOKEN_DOCS = 'https://code.claude.com/docs/en/authentication';

export function claudeSignInText(state: 'none' | 'signed-in' | 'rejected', version: number | null): string {
  const added = version ? new Date(version).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : null;
  if (state === 'signed-in') return `Signed in${added ? `. Added ${added}; a token lasts a year from when you make it` : ''}.`;
  if (state === 'rejected') return 'Claude rejected this sign-in. Add a new token.';
  return 'Not signed in. Claude turns in the cloud do not start until you are.';
}

/**
 * Settings → Cloud → Claude (docs/system/self-hosted-cloud.md §22.3, SL2). The
 * person pastes a `claude setup-token`; it goes to their cloud host and is kept
 * nowhere on this Mac. Every cloud workspace runs Claude on it.
 */
export function CloudSignIns() {
  const status = useCloudStatus();
  const [view, setView] = useState<View | null | undefined>(undefined);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const reload = useCallback(() => void window.sideboard.getCloudSignIns?.().then(setView), []);
  const asked = status?.signIns?.map((a) => `${a.service}:${a.reason}`).join(',');
  useEffect(reload, [reload, status?.online, status?.hold, asked]);
  if (view === undefined) return null;
  const card = (body: React.ReactNode) => (
    <div className="settings-section settings-section-card">
      <div className="settings-section-title">Claude</div>
      {body}
      {message ? <p className="settings-hint">{message}</p> : null}
    </div>
  );
  if (view === null) return card(<p className="settings-hint">Your cloud host is not connected. Sign in once it is online.</p>);
  if (!view.supported) return card(<p className="settings-hint">Your cloud host is from an older release. Run sideboard cloud deploy to update it.</p>);
  const claude = view.services.find((s) => s.service === 'claude') ?? { state: 'none' as const, version: null };
  const save = () => {
    setBusy(true);
    setMessage(null);
    void window.sideboard
      .addCloudClaudeSignIn(token)
      .then((result) => {
        setMessage(result.message);
        if (result.ok) setToken('');
      })
      .finally(() => {
        setBusy(false);
        reload();
      });
  };
  const revoke = () => {
    if (!confirming) return setConfirming(true);
    setConfirming(false);
    setBusy(true);
    void window.sideboard
      .revokeCloudSignIn('claude', claude.version!)
      .then((state) => {
        const done = state === 'revoked-on-host' ? 'Removed from your cloud host.' : 'Recorded. Your cloud host removes it when it is back.';
        const after = 'Also sign it out at claude.ai → Settings → Account.';
        setMessage(`${done} ${after}`);
        // A workspace that does not answer is stopped after half a minute: the result says so when it is known.
        if (state === 'revoked-on-host') void window.sideboard.getCloudRevokeNote?.('signin:claude', claude.version!).then((note) => note && setMessage((now) => (now === `${done} ${after}` ? `${done} ${note} ${after}` : now)));
      })
      .finally(() => {
        setBusy(false);
        reload();
      });
  };
  return card(
    <>
      <p className="settings-hint">
        Cloud agents run Claude on your subscription. Run <code>claude setup-token</code> in a terminal and paste what it prints. It is sent to your cloud host
        and not saved on this Mac.{' '}
        <button type="button" className="settings-link" onClick={() => void window.sideboard.openExternal(CLAUDE_SETUP_TOKEN_DOCS)}>
          About setup-token
        </button>
      </p>
      <div className="settings-mac-row">
        <span>{claudeSignInText(claude.state, claude.version)}</span>
        {claude.state !== 'none' && claude.version ? (
          <button type="button" disabled={busy} onClick={revoke}>
            {confirming ? 'Stop cloud agents and revoke' : 'Revoke'}
          </button>
        ) : null}
      </div>
      <div className="settings-mac-row">
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="sk-ant-oat01-…"
          aria-label="Claude setup token"
          value={token}
          disabled={busy}
          onChange={(e) => setToken(e.target.value)}
        />
        <button type="button" className={claude.state === 'signed-in' ? undefined : 'primary'} disabled={busy || !token.trim()} onClick={save}>
          {busy ? 'Sending…' : claude.state === 'none' ? 'Sign in' : 'Replace'}
        </button>
      </div>
      <p className="settings-hint">
        An agent in a cloud workspace can read this token, as it can read your sign-in on this Mac. Several agents running unattended may not count as
        ordinary use of your plan.
      </p>
    </>,
  );
}
