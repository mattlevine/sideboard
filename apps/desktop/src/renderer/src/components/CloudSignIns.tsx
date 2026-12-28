import { useCallback, useEffect, useState } from 'react';
import type { CloudSignIns as View } from '@sideboard-ai/core';
import { useCloudStatus } from '../lib/cloud-status';

/** Anthropic's page on `claude setup-token`. */
export const CLAUDE_SETUP_TOKEN_DOCS = 'https://code.claude.com/docs/en/authentication';

type State = 'none' | 'signed-in' | 'rejected';
const added = (version: number | null) => (version ? new Date(version).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : null);

export function claudeSignInText(state: State, version: number | null): string {
  const on = added(version);
  if (state === 'signed-in') return `Signed in${on ? `. Added ${on}; a token lasts a year from when you make it` : ''}.`;
  if (state === 'rejected') return 'Claude rejected this sign-in. Add a new token.';
  return 'Not signed in. Claude turns in the cloud do not start until you are.';
}

export function chatGptSignInText(state: State, version: number | null): string {
  const on = added(version);
  if (state === 'signed-in') return `Signed in${on ? `. Added ${on}` : ''}. Your cloud host renews it.`;
  if (state === 'rejected') return 'OpenAI ended this sign-in. Sign in again.';
  return 'Not signed in. Codex turns in the cloud do not start until you are.';
}

const AGENT_CAN_READ = 'Several agents running unattended may not count as ordinary use of your plan.';

type Props = { state: State; version: number | null; busy: boolean; run: (job: Promise<{ message: string; more?: Promise<string> }>) => void };

/** Revoke asks twice: it ends running agents. */
function Revoke({ service, version, busy, run, after }: { service: 'claude' | 'codex'; version: number; busy: boolean; run: Props['run']; after: string }) {
  const [confirming, setConfirming] = useState(false);
  const revoke = () => {
    if (!confirming) return setConfirming(true);
    setConfirming(false);
    run(
      window.sideboard.revokeCloudSignIn(service, version).then((state) => {
        const done = state === 'revoked-on-host' ? 'Removed from your cloud host.' : 'Recorded. Your cloud host removes it when it is back.';
        // A workspace that does not answer is stopped after half a minute: the result says so when it is known.
        const note = state === 'revoked-on-host' ? window.sideboard.getCloudRevokeNote?.(`signin:${service}`, version) : undefined;
        return { message: `${done} ${after}`, more: note?.then((text) => (text ? `${done} ${text} ${after}` : '')) };
      }),
    );
  };
  return (
    <button type="button" disabled={busy} onClick={revoke}>
      {confirming ? 'Stop cloud agents and revoke' : 'Revoke'}
    </button>
  );
}

function Claude({ state, version, busy, run }: Props) {
  const [token, setToken] = useState('');
  const save = () =>
    run(
      window.sideboard.addCloudClaudeSignIn(token).then((result) => {
        if (result.ok) setToken('');
        return result;
      }),
    );
  return (
    <>
      <p className="settings-hint">
        Cloud agents run Claude on your subscription. Run <code>claude setup-token</code> in a terminal and paste what it prints. It is sent to your cloud host
        and not saved on this Mac.{' '}
        <button type="button" className="settings-link" onClick={() => void window.sideboard.openExternal(CLAUDE_SETUP_TOKEN_DOCS)}>
          About setup-token
        </button>
      </p>
      <div className="settings-mac-row">
        <span>{claudeSignInText(state, version)}</span>
        {state !== 'none' && version ? <Revoke service="claude" version={version} busy={busy} run={run} after="Also sign it out at claude.ai → Settings → Account." /> : null}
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
        <button type="button" className={state === 'signed-in' ? undefined : 'primary'} disabled={busy || !token.trim()} onClick={save}>
          {busy ? 'Sending…' : state === 'none' ? 'Sign in' : 'Replace'}
        </button>
      </div>
      <p className="settings-hint">An agent in a cloud workspace can read this token, as it can read your sign-in on this Mac. {AGENT_CAN_READ}</p>
    </>
  );
}

function ChatGpt({ state, version, busy, run, device }: Props & { device: { url?: string; code?: string } | undefined }) {
  const [waiting, setWaiting] = useState(false);
  const browser = () => {
    setWaiting(true);
    run(window.sideboard.addCloudCodexSignIn().finally(() => setWaiting(false)));
  };
  return (
    <>
      <p className="settings-hint">
        Cloud agents run Codex on your ChatGPT plan. Signing in opens your browser and makes a separate sign-in for your cloud host; this Mac’s own Codex
        sign-in is not touched.
      </p>
      <div className="settings-mac-row">
        <span>{chatGptSignInText(state, version)}</span>
        {state !== 'none' && version ? <Revoke service="codex" version={version} busy={busy} run={run} after="Check at chatgpt.com → Settings → Security that it is signed out, and sign it out there if not: your host’s sign-out may not reach OpenAI." /> : null}
      </div>
      <div className="settings-mac-row">
        <button type="button" className={state === 'signed-in' ? undefined : 'primary'} disabled={busy} onClick={browser}>
          {waiting ? 'Waiting for your browser…' : state === 'none' ? 'Sign in to ChatGPT' : 'Sign in again'}
        </button>
        {waiting ? (
          <button type="button" onClick={() => void window.sideboard.cancelCloudCodexSignIn()}>
            Cancel
          </button>
        ) : (
          <button type="button" className="settings-link" disabled={busy} onClick={() => run(window.sideboard.addCloudCodexDeviceCode())}>
            Use a code instead
          </button>
        )}
      </div>
      {device ? <DeviceCode url={device.url} code={device.code} /> : null}
      <p className="settings-hint">An agent in a cloud workspace can read its access token, which your host renews; it never gets the refresh token. {AGENT_CAN_READ}</p>
    </>
  );
}

export function DeviceCode({ url, code }: { url?: string | undefined; code?: string | undefined }) {
  if (!url || !code) return null;
  return (
    <div className="settings-mac-row">
      <span>
        Enter <code>{code}</code> on OpenAI’s page. Device codes must be on in your ChatGPT security settings.
      </span>
      <button type="button" onClick={() => void window.sideboard.openExternal(url)}>
        Open the page
      </button>
    </div>
  );
}

/**
 * Settings → Cloud → your subscriptions (docs/system/self-hosted-cloud.md §22.3).
 * Every cloud workspace runs Claude and Codex on them.
 */
export function CloudSignIns() {
  const status = useCloudStatus();
  const [view, setView] = useState<View | null | undefined>(undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const [messages, setMessages] = useState<Record<string, string>>({});
  const reload = useCallback(() => void window.sideboard.getCloudSignIns?.().then(setView), []);
  const asked = status?.signIns?.map((a) => `${a.service}:${a.reason}`).join(',');
  useEffect(reload, [reload, status?.online, status?.hold, asked]);
  if (view === undefined) return null;
  const card = (title: string, key: string, body: React.ReactNode) => (
    <div key={key} className="settings-section settings-section-card">
      <div className="settings-section-title">{title}</div>
      {body}
      {messages[key] ? <p className="settings-hint">{messages[key]}</p> : null}
    </div>
  );
  if (view === null) return card('Claude and ChatGPT', 'none', <p className="settings-hint">Your cloud host is not connected. Sign in once it is online.</p>);
  if (!view.supported) return card('Claude and ChatGPT', 'old', <p className="settings-hint">Your cloud host is from an older release. Run sideboard cloud upgrade to update it.</p>);
  const of = (service: 'claude' | 'codex') => view.services.find((s) => s.service === service);
  const props = (service: 'claude' | 'codex'): Props => ({
    state: of(service)?.state ?? 'none',
    version: of(service)?.version ?? null,
    busy: busy === service,
    run: (job) => {
      setBusy(service);
      setMessages((m) => ({ ...m, [service]: '' }));
      void job
        .then((result) => {
          setMessages((m) => ({ ...m, [service]: result.message }));
          void result.more?.then((text) => text && setMessages((m) => (m[service] === result.message ? { ...m, [service]: text } : m)));
        })
        .finally(() => {
          setBusy(null);
          reload();
        });
    },
  });
  const device = status?.signIns?.find((a) => a.reason === 'device');
  return (
    <>
      {card('Claude', 'claude', <Claude {...props('claude')} />)}
      {of('codex') ? card('ChatGPT', 'codex', <ChatGpt {...props('codex')} device={device} />) : null}
    </>
  );
}
