import { useCallback, useEffect, useState } from 'react';
import type { CloudAssistantsView } from '@sideboard-ai/core';
import { useCloudStatus } from '../lib/cloud-status';
import '../styles/cloud-assistants.css';

const REVOKE_TEXT = {
  'revoked-on-host': 'Revoked on your cloud host',
  'recorded-on-relay': 'Recorded on the relay, waiting for your cloud host',
  'not-recorded': 'Not recorded yet, retrying',
} as const;

const when = (ms: number | null) => (ms ? new Date(ms).toLocaleString() : '—');

/** The connector's state from the host (S3b-c), in plain words; its error as the host gave it. */
export function runnerText(runner: CloudAssistantsView['runner'] | undefined): string {
  if (!runner) return 'Waiting for your cloud host';
  if (runner.state === 'error') return `Not serving: ${runner.error ?? 'the connector stopped'}`;
  if (runner.state === 'certificate') return 'Getting a certificate…';
  if (runner.state === 'starting') return 'Starting…';
  if (runner.state === 'serving') return runner.tunnel === 'connected' || runner.tunnel === null ? 'Serving' : 'Serving, connecting to the edge…';
  return 'Off';
}

/**
 * Settings → Cloud → Assistants (docs/system/self-hosted-cloud.md §17.1, S3b). Off by default.
 * Turning it on gives the cloud host its own assistant address (claude.ai, ChatGPT reach your
 * cloud workspaces while this Mac is off). Each sign-in is approved on the phone, which signs
 * it; this Mac's Needs you shows the request for information only, and the host refuses this
 * Mac's signature on it (§17.4). Revoke writes a revocation-log entry; "Revoked on your cloud
 * host" shows only with the host's acknowledgement.
 */
export function CloudAssistants() {
  const status = useCloudStatus();
  const [view, setView] = useState<CloudAssistantsView | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [revokes, setRevokes] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState(false);
  const reload = useCallback(() => void window.sideboard.getCloudAssistants().then(setView), []);
  useEffect(reload, [reload, status?.online, status?.hold]);
  // While the address is being set up (or failing), look again every 2 s, so its progress and any error show (security review, finding 14).
  const settling = Boolean(view?.on && (!view.url || (view.runner && view.runner.state !== 'serving')));
  useEffect(() => {
    if (!settling) return;
    const id = window.setInterval(reload, 2000);
    return () => window.clearInterval(id);
  }, [settling, reload]);
  if (view === undefined) return null;
  const change = (c: { on?: boolean; projects?: string[]; dailyCreates?: number }) => {
    setBusy(true);
    setMessage(null);
    void window.sideboard
      .setCloudAssistants(c)
      .then((r) => setMessage(r.ok ? null : r.message))
      .finally(() => {
        setBusy(false);
        reload();
      });
  };
  if (view === null) {
    return (
      <div className="settings-section settings-section-card">
        <div className="settings-section-title">Assistants</div>
        <p className="settings-hint">Your cloud host is not connected. Assistants can be turned on once it is online.</p>
      </div>
    );
  }
  const chosen = view.projects.filter((p) => p.chosen).map((p) => p.id);
  const toggleProject = (id: string) => {
    const all = view.projects.map((p) => p.id);
    const next = chosen.includes(id) ? chosen.filter((p) => p !== id) : [...chosen, id];
    // Every project chosen is stored as "all projects" (new ones included).
    change({ projects: next.length === all.length ? [] : next });
  };
  const live = view.grants.filter((g) => !g.revokedAt);
  return (
    <div className="settings-section settings-section-card cloud-assistants">
      <div className="settings-section-title">Assistants</div>
      <p className="settings-hint">
        Let claude.ai or ChatGPT create and steer your cloud workspaces while this Mac is off. Each sign-in asks you on your phone, with a code to match. Assistants see status, never chat text.
      </p>
      <div className="settings-mac-row">
        <span>{view.on ? 'On' : 'Off'}</span>
        <button type="button" className={view.on ? '' : 'primary'} disabled={busy} onClick={() => change({ on: !view.on })}>
          {view.on ? 'Turn off' : 'Turn on'}
        </button>
      </div>
      {message ? <p className="settings-hint cloud-assistants-error">{message}</p> : null}
      {view.on ? (
        <>
          <div className="settings-mac-row">
            <span>Address</span>
            <span className={`settings-hint${view.runner?.state === 'error' ? ' cloud-assistants-error' : ''}`}>{runnerText(view.runner)}</span>
          </div>
          <div className="settings-mac-row">
            <span>Connector URL</span>
            {view.url ? (
              <span className="cloud-assistants-url">
                <code className="connector-code">{view.url}</code>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(view.url!);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  }}
                >
                  {copied ? 'Copied' : 'Copy'}
                </button>
              </span>
            ) : (
              <span className="settings-hint">Getting an address…</span>
            )}
          </div>
          <div className="cloud-assistants-subtitle">Projects assistants may reach</div>
          <div className="cloud-assistants-projects">
            {view.projects.length === 0 ? <span className="settings-hint">No projects on your cloud host yet.</span> : null}
            {view.projects.map((p) => (
              <label key={p.id} className="cloud-assistants-project">
                <input type="checkbox" checked={p.chosen} disabled={busy || (p.chosen && chosen.length === 1)} onChange={() => toggleProject(p.id)} />
                {p.name}
              </label>
            ))}
          </div>
          <div className="settings-mac-row">
            <span>New workspaces per assistant, per day</span>
            <input
              type="number"
              min={1}
              max={100}
              className="cloud-assistants-limit"
              defaultValue={view.dailyCreates}
              disabled={busy}
              onBlur={(e) => {
                const n = Number(e.currentTarget.value);
                if (Number.isInteger(n) && n >= 1 && n <= 100 && n !== view.dailyCreates) change({ dailyCreates: n });
              }}
            />
          </div>
        </>
      ) : null}
      <div className="cloud-assistants-subtitle">Connected assistants</div>
      {view.grants.length === 0 ? <p className="settings-hint">None yet.</p> : null}
      <div className="settings-mac-list">
        {view.grants.map((g) => (
          <div key={g.id} className="settings-mac-row cloud-assistants-grant">
            <span>
              “{g.clientName}” <span className="settings-hint">(self-reported{g.verified ? ', metadata verified' : ''}) · {g.redirectHost}</span>
              <span className="settings-hint cloud-assistants-meta">
                {g.scopes.includes('cloud:write') ? 'Create and steer' : 'Status only'} · since {when(g.createdAt)} · last used {when(g.lastUsedAt)}
                {revokes[g.id] ? ` · ${revokes[g.id]}` : g.revokedAt ? ' · Revoked' : ''}
              </span>
            </span>
            {g.revokedAt ? null : (
              <button
                type="button"
                onClick={() =>
                  void window.sideboard.revokeCloudAssistant(g.id).then((state) => {
                    setRevokes((prev) => ({ ...prev, [g.id]: REVOKE_TEXT[state] }));
                    reload();
                  })
                }
              >
                Revoke
              </button>
            )}
          </div>
        ))}
      </div>
      {live.length > 0 ? <p className="settings-hint">Lock my cloud (Settings → Remote) also revokes every assistant.</p> : null}
    </div>
  );
}
