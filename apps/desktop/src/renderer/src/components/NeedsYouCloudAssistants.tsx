import { useState } from 'react';
import type { MacCloudStatus } from '@sideboard-ai/core';
import '../styles/connectors.css';
import '../styles/cloud-assistants.css';

type Consent = NonNullable<MacCloudStatus['consents']>[number];
type WriteAsk = NonNullable<MacCloudStatus['writeAsks']>[number];

const scopeText = (scopes: string[]) => (scopes.includes('cloud:write') ? 'See status, create cloud workspaces and send them work' : 'See cloud workspaces’ status');

/**
 * Assistants on the cloud host asking for the person (docs/system/self-hosted-cloud.md §17.4, S3b).
 * A consent shows three codes: the person picks the one their browser shows, then Allow. A wrong
 * pick signs nothing. The redirect host, how the app was identified, and the name it gave itself
 * are separate lines; the name is labelled as self-reported. Merge and archive requests are signed
 * over their exact target. Every answer is this Mac's signature; an assistant can answer none.
 */
export function NeedsYouCloudAssistants({ consents, writeAsks }: { consents: Consent[]; writeAsks: WriteAsk[] }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [messages, setMessages] = useState<Record<string, string>>({});
  if (consents.length === 0 && writeAsks.length === 0) return null;
  const done = (askId: string) => (r: { ok: boolean; message: string }) => {
    if (!r.ok) setMessages((prev) => ({ ...prev, [askId]: r.message }));
  };
  const consent = (askId: string, decision: 'allow' | 'deny') => {
    setBusy(askId);
    void window.sideboard
      .answerCloudConsent(askId, decision, picked[askId] ?? null)
      .then(done(askId))
      .finally(() => setBusy(null));
  };
  const write = (askId: string, decision: 'allow' | 'deny') => {
    setBusy(askId);
    void window.sideboard
      .answerCloudWriteAsk(askId, decision)
      .then(done(askId))
      .finally(() => setBusy(null));
  };
  return (
    <section className="needs-you-connectors cloud-asks" aria-label="Assistants waiting for you">
      {consents.map((c) => (
        <div key={c.askId} className="connector-request cloud-consent">
          <div className="connector-request-text">
            <strong>Allow an assistant to use your cloud?</strong>
            <div className="cloud-consent-label">Pick the code your browser shows</div>
            <div className="cloud-consent-codes" role="radiogroup" aria-label="Code in your browser">
              {c.codes.map((code) => (
                <button
                  key={code}
                  type="button"
                  role="radio"
                  aria-checked={picked[c.askId] === code}
                  className={`cloud-consent-code${picked[c.askId] === code ? ' picked' : ''}`}
                  onClick={() => setPicked((prev) => ({ ...prev, [c.askId]: code }))}
                >
                  {code}
                </button>
              ))}
            </div>
            <dl className="cloud-consent-facts">
              <dt>Returns to</dt>
              <dd className="connector-code">{c.redirectHost}</dd>
              <dt>Identified by</dt>
              <dd>{c.verification === 'cimd' ? `Client metadata fetched from ${c.metadataHost ?? 'a known assistant'}` : 'Self-registered (not verified)'}</dd>
              <dt>Calls itself</dt>
              <dd>
                “{c.clientName}” <span className="settings-hint">(self-reported)</span>
              </dd>
              <dt>Access</dt>
              <dd>{scopeText(c.scopes)}</dd>
              <dt>Projects</dt>
              <dd>{c.projectNames.join(', ') || '—'}</dd>
            </dl>
            {messages[c.askId] ? <div className="settings-hint">{messages[c.askId]}</div> : null}
          </div>
          <div className="connector-request-actions">
            <button type="button" disabled={busy === c.askId} onClick={() => consent(c.askId, 'deny')}>
              Deny
            </button>
            <button type="button" className="primary" disabled={busy === c.askId || !picked[c.askId]} onClick={() => consent(c.askId, 'allow')}>
              {busy === c.askId ? 'Sending…' : 'Allow'}
            </button>
          </div>
        </div>
      ))}
      {writeAsks.map((w) => (
        <div key={w.askId} className="connector-request cloud-mcp-ask">
          <div className="connector-request-text">
            <strong>{w.title}</strong>
            {w.detail ? <div className="settings-hint">{w.detail}</div> : null}
            <div className="settings-hint">
              Cloud workspace <span className="connector-code">{w.workspace}</span> · asked by an assistant
            </div>
            {messages[w.askId] ? <div className="settings-hint">{messages[w.askId]}</div> : null}
          </div>
          <div className="connector-request-actions">
            <button type="button" disabled={busy === w.askId} onClick={() => write(w.askId, 'deny')}>
              Deny
            </button>
            <button type="button" className="primary" disabled={busy === w.askId} onClick={() => write(w.askId, 'allow')}>
              {busy === w.askId ? 'Sending…' : w.kind === 'merge' ? 'Approve merge' : 'Archive'}
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}
