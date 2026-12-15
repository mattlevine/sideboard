import { useEffect, useState } from 'react';
import type { CloudCandidate, MacCloudStatus } from '@sideboard-ai/core';
import '../styles/connectors.css';
import { NeedsYouCloudAsks } from './NeedsYouCloudAsks';

/**
 * "Approve your cloud host" above the Needs you inbox
 * (docs/system/self-hosted-cloud.md §2.3, §6.2). Approve exists only when the
 * key that came through the relay equals, byte for byte, the key `deploy` read
 * through Fly exec; the codes are shown so a person can see a substitution.
 * The sheet lists Settings → Environment keys by project, all off by default.
 * Above it, any `mcp-write` asks from cloud workspaces (NeedsYouCloudAsks).
 */
export function NeedsYouCloud({ status }: { status: MacCloudStatus | null }) {
  return (
    <>
      <NeedsYouCloudAsks asks={status?.asks ?? []} />
      <CloudApproval status={status} />
    </>
  );
}

function CloudApproval({ status }: { status: MacCloudStatus | null }) {
  const view = status?.view;
  const [candidates, setCandidates] = useState<CloudCandidate[]>([]);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    if (view?.kind !== 'approve') return;
    void window.sideboard.listCloudCandidates?.().then(setCandidates);
  }, [view?.kind]);
  if (!view || (view.kind !== 'approve' && view.kind !== 'mismatch')) return null;
  if (view.kind === 'mismatch') {
    return (
      <section className="needs-you-connectors" aria-label="Your cloud host">
        <div className="connector-request">
          <div className="connector-request-text">
            <div>
              <strong>Your cloud host did not match</strong>
            </div>
            <div className="settings-hint">
              The relay delivered code <span className="connector-code">{view.code}</span>; deploy read{' '}
              <span className="connector-code">{view.execCode}</span>.
            </div>
            <div className="settings-hint">{view.text}</div>
          </div>
        </div>
      </section>
    );
  }
  const toggle = (id: string) =>
    setChosen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const approve = () => {
    setBusy(true);
    setMessage(null);
    void window.sideboard
      .approveCloudHost([...chosen])
      .then((result) => setMessage(result.message))
      .finally(() => setBusy(false));
  };
  return (
    <section className="needs-you-connectors" aria-label="Your cloud host">
      <div className="connector-request cloud-approve">
        <div className="connector-request-text">
          <div>
            <strong>Approve your cloud host</strong>
          </div>
          <div className="settings-hint">
            Code <span className="connector-code">{view.code}</span> · deploy printed{' '}
            <span className="connector-code">{view.execCode}</span>
          </div>
          {candidates.length > 0 ? (
            <div className="cloud-approve-items">
              <div className="settings-hint">Also in my cloud (sent once, encrypted to this host):</div>
              {candidates.map((c) => (
                <label key={c.id} className="cloud-approve-item">
                  <input type="checkbox" checked={chosen.has(c.id)} disabled={busy} onChange={() => toggle(c.id)} />
                  <span>{c.kind === 'mcp' ? `${c.key} (MCP server)` : c.key}</span>
                  <span className="settings-hint">
                    {c.project ? c.project.split('/').pop() : 'All projects'}
                    {c.signIn ? ' · signs in again for your cloud' : ''}
                  </span>
                </label>
              ))}
            </div>
          ) : null}
          {message ? <div className="settings-hint">{message}</div> : null}
        </div>
        <div className="connector-request-actions">
          <button type="button" className="primary" disabled={busy} onClick={approve}>
            {busy ? 'Approving…' : 'Approve'}
          </button>
        </div>
      </div>
    </section>
  );
}
