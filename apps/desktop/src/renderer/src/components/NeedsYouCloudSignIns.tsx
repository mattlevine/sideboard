import type { CloudSignInAsk } from '@sideboard-ai/core';
import { requestOpenSettings } from '../lib/settings-link';
import '../styles/connectors.css';

/** The cloud host asks the person to sign in to a subscription (§22.3). Signing in happens in Settings → Cloud. */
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
          </div>
          <div className="connector-request-actions">
            <button type="button" className="primary" onClick={() => requestOpenSettings('cloud')}>
              Sign in
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}
