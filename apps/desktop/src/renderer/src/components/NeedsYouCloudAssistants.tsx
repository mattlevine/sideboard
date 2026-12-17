import type { MacCloudStatus } from '@sideboard-ai/core';
import '../styles/connectors.css';
import '../styles/cloud-assistants.css';

type Consent = NonNullable<MacCloudStatus['consents']>[number];
type WriteAsk = NonNullable<MacCloudStatus['writeAsks']>[number];

const scopeText = (scopes: string[]) => (scopes.includes('cloud:write') ? 'See status, create cloud workspaces and send them work' : 'See cloud workspaces’ status');

/**
 * Assistants on the cloud host waiting for the person (docs/system/self-hosted-cloud.md §17.4, S3b).
 * Consent, merges and archives are signed on the phone: the host refuses this Mac's
 * signature on them. Here they are information only, so the person knows to look at
 * their phone and can see what is asked: the redirect host, how the app was identified,
 * the name it gave itself (labelled as self-reported), the access and the projects.
 * The browser's code is not shown here; the person matches it on the phone.
 */
export function NeedsYouCloudAssistants({ consents, writeAsks }: { consents: Consent[]; writeAsks: WriteAsk[] }) {
  if (consents.length === 0 && writeAsks.length === 0) return null;
  return (
    <section className="needs-you-connectors cloud-asks" aria-label="Assistants waiting for you">
      {consents.map((c) => (
        <div key={c.askId} className="connector-request cloud-consent">
          <div className="connector-request-text">
            <strong>An assistant asks to use your cloud</strong>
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
          </div>
          <div className="connector-request-actions cloud-on-phone">Approve or deny on your phone</div>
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
          </div>
          <div className="connector-request-actions cloud-on-phone">Approve or deny on your phone</div>
        </div>
      ))}
    </section>
  );
}
