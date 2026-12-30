import { useEffect, useState } from 'react';
import type { CloudCandidate, MacCloudStatus } from '@sideboard-ai/core';
import '../styles/connectors.css';
import { NeedsYouCloudAsks } from './NeedsYouCloudAsks';
import { NeedsYouCloudCopy } from './NeedsYouCloudCopy';
import { NeedsYouCloudNotices } from './NeedsYouCloudNotices';
import { NeedsYouCloudQueued } from './NeedsYouCloudQueued';
import { NeedsYouCloudReturns } from './NeedsYouCloudReturns';
import { NeedsYouCloudSignIns } from './NeedsYouCloudSignIns';
import { NeedsYouCloudAssistants } from './NeedsYouCloudAssistants';
import { CloudConnectionApprovalList, NeedsYouCloudConnections } from './CloudConnectionShare';
import { CloudMcpApprovalList, NeedsYouCloudMcp } from './CloudMcpShare';

/**
 * "Approve your cloud host" above the Needs you inbox
 * (docs/system/self-hosted-cloud.md §2.3, §6.2). Approve exists only when the
 * key that came through the relay equals, byte for byte, the key `deploy` read
 * through Fly exec; the codes are shown so a person can see a substitution.
 * The sheet lists Settings → Environment keys by project, all off by default,
 * and MCP servers, shared unless marked This Mac only (§23, CloudMcpShare).
 * Each chosen key is shared with this Mac unless the person marks it
 * cloud-only (a separate key used only in the cloud); while cloud workspaces
 * are in preview, only cloud-only keys reach a workspace (§2.5). The plan-terms
 * note is T7 (§8): both run on the subscription sign-ins.
 * An MCP server has no cloud-only mark: its credentials stay on the cloud
 * host and never reach a workspace. Nor does a key that a Sprites stack keeps
 * as a Connector (Anthropic, OpenAI; §21.23): it never reaches a workspace either. Above it, any `mcp-write` asks from cloud
 * workspaces (NeedsYouCloudAsks).
 */
export function NeedsYouCloud({ status }: { status: MacCloudStatus | null }) {
  return (
    <>
      <NeedsYouCloudReturns status={status} />
      <NeedsYouCloudAsks asks={status?.asks ?? []} />
      <NeedsYouCloudSignIns signIns={status?.signIns ?? []} />
      <NeedsYouCloudQueued queued={status?.queued ?? []} />
      <NeedsYouCloudNotices notices={status?.notices ?? []} />
      <NeedsYouCloudAssistants consents={status?.consents ?? []} writeAsks={status?.writeAsks ?? []} />
      <NeedsYouCloudMcp status={status} />
      <NeedsYouCloudConnections status={status} />
      <CloudApproval status={status} />
      <NeedsYouCloudCopy status={status} />
    </>
  );
}

function CloudApproval({ status }: { status: MacCloudStatus | null }) {
  const view = status?.view;
  const [candidates, setCandidates] = useState<CloudCandidate[]>([]);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [cloudOnly, setCloudOnly] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    if (view?.kind !== 'approve') return;
    void window.sideboard.listCloudCandidates?.().then(setCandidates);
  }, [view?.kind]);
  if (!status || !view || (view.kind !== 'approve' && view.kind !== 'mismatch')) return null;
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
  const flip = (set: (f: (prev: Set<string>) => Set<string>) => void, id: string) =>
    set((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggle = (id: string) => flip(setChosen, id);
  const approve = () => {
    setBusy(true);
    setMessage(null);
    void window.sideboard
      .approveCloudHost([...chosen], [...cloudOnly].filter((id) => chosen.has(id)))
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
          <CloudMcpApprovalList status={status} />
          <CloudConnectionApprovalList status={status} />
          {candidates.some((c) => c.kind !== 'mcp') ? (
            <div className="cloud-approve-items">
              <div className="settings-hint">Also in my cloud (off until you check it):</div>
              {candidates.filter((c) => !c.leftOut && c.kind !== 'mcp').map((c) => (
                <div key={c.id} className="cloud-approve-row">
                  <label className="cloud-approve-item">
                    <input type="checkbox" checked={chosen.has(c.id)} disabled={busy} onChange={() => toggle(c.id)} />
                    <span>{c.key}</span>
                    <span className="settings-hint">{c.project ? c.project.split('/').pop() : 'All projects'}</span>
                  </label>
                  {chosen.has(c.id) && c.connector ? (
                    <div className="cloud-approve-item cloud-approve-only settings-hint">Kept by Sprites as a Connector: a workspace gets a placeholder, never the key</div>
                  ) : chosen.has(c.id) ? (
                    <label className="cloud-approve-item cloud-approve-only">
                      <input type="checkbox" checked={cloudOnly.has(c.id)} disabled={busy} onChange={() => flip(setCloudOnly, c.id)} />
                      <span>Cloud-only key</span>
                      <span className="settings-hint">{cloudOnly.has(c.id) ? 'Used only in the cloud' : 'Shared with this Mac: cloud workspaces will not get it during the preview'}</span>
                    </label>
                  ) : null}
                </div>
              ))}
              {candidates.some((c) => c.leftOut && c.kind !== 'mcp' && !c.connection) ? (
                <div className="settings-hint">
                  Left out, because GitHub, Fly and Sprites tokens never go to the cloud: {candidates.filter((c) => c.leftOut && c.kind !== 'mcp' && !c.connection).map((c) => c.key).join(', ')}
                </div>
              ) : null}
              {candidates.some((c) => c.connection) ? (
                <div className="settings-hint">
                  Left out, because a connected token goes only from Settings → Connectors: {candidates.filter((c) => c.connection).map((c) => c.key).join(', ')}
                </div>
              ) : null}
            </div>
          ) : null}
          <div className="settings-hint cloud-approve-terms">
            Claude and Codex run in the cloud on your subscriptions: after approving, sign in under Settings → Cloud. No API key stands in for them. Several
            unattended agents may not count as ordinary use of a plan. No GitHub, Fly or Sprites token goes to the cloud: after approving, create your GitHub
            App in Settings → Cloud.
          </div>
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
