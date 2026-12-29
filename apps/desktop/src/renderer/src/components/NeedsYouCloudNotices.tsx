import type { CloudNotice } from '@sideboard-ai/core';
import { dismissNotice, useDismissedNotices, visibleNotices } from '../lib/cloud-status';
import '../styles/connectors.css';

/** A budget or cap notice: the limits it is about live in stack.toml, so it says where. */
export const isLimitNotice = (askId: string) => /^(?:spend|budget|cap)-/.test(askId);

/**
 * The cloud host's notices in Needs you (docs/cloud-preview.md): the monthly
 * spend or machine-hour budget at 80% or reached, a cap hit, an archive waiting
 * for a device. Information only: nothing to sign, and they do not count in the
 * badge, but they keep Needs you from reading "Nothing needs you" (cloudHasRows).
 * Dismiss hides one on this Mac; the host keeps it.
 */
export function NeedsYouCloudNotices({ notices }: { notices: readonly CloudNotice[] }) {
  const shown = visibleNotices(notices, useDismissedNotices());
  if (shown.length === 0) return null;
  return (
    <section className="needs-you-connectors" aria-label="Notices from your cloud">
      {shown.map((n) => (
        <div key={n.askId} className="connector-request">
          <div className="connector-request-text">
            <div>
              <strong>{n.title}</strong>
            </div>
            <div className="settings-hint">
              From your cloud host.{isLimitNotice(n.askId) ? ' Settings → Cloud shows the limits, set in ~/.sideboard/cloud/stack.toml.' : ''}
              {n.text ? ` ${n.text}` : ''}
            </div>
          </div>
          <div className="connector-request-actions">
            <button type="button" onClick={() => dismissNotice(n, notices)}>
              Dismiss
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}
