import type { CloudSignInAsk } from '@sideboard-ai/core';
import { requestOpenSettings } from '../lib/settings-link';
import '../styles/connectors.css';

/** The cloud host asks the person to sign in to a subscription (§22.3): in Settings → Cloud, or with its code on OpenAI’s page. */
export function NeedsYouCloudSignIns({ signIns }: { signIns: readonly CloudSignInAsk[] }) {
  if (signIns.length === 0) return null;
  return (
    <section className="needs-you-connectors" aria-label="Sign-ins for your cloud">
      {signIns.map((ask) => (
        <div key={ask.askId} className="connector-request">
          <div className="connector-request-text">
            <div>
              <strong>{ask.title}</strong>
            </div>
            <div className="settings-hint">{ask.detail}</div>
            {ask.code ? (
              <div>
                <code>{ask.code}</code>
              </div>
            ) : null}
          </div>
          <div className="connector-request-actions">
            <button type="button" className="primary" onClick={() => (ask.url ? void window.sideboard.openExternal(ask.url) : requestOpenSettings('cloud'))}>
              {ask.url ? 'Open the page' : 'Sign in'}
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}
