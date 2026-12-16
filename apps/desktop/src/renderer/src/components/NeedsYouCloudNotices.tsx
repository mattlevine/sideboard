import { useState } from 'react';
import type { CloudNotice } from '@sideboard-ai/core';
import '../styles/connectors.css';

const DISMISSED_KEY = 'sideboard.cloud.dismissedNotices';

function readDismissed(): string[] {
  try {
    const raw = JSON.parse(window.localStorage.getItem(DISMISSED_KEY) ?? '[]') as unknown;
    return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/** The notices still to show: the host's open ones this Mac has not dismissed. */
export function visibleNotices(notices: readonly CloudNotice[], dismissed: readonly string[]): CloudNotice[] {
  return notices.filter((n) => !dismissed.includes(n.askId));
}

/**
 * The cloud host's notices in Needs you (docs/cloud-preview.md): the monthly
 * spend or machine-hour budget at 80% or reached, a cap hit, an archive waiting
 * for a device. Information only: nothing to sign, and they do not count as
 * needing you. Dismiss hides one on this Mac; the host keeps it.
 */
export function NeedsYouCloudNotices({ notices }: { notices: readonly CloudNotice[] }) {
  const [dismissed, setDismissed] = useState<string[]>(readDismissed);
  const shown = visibleNotices(notices, dismissed);
  if (shown.length === 0) return null;
  const dismiss = (askId: string) => {
    // Only ids the host still lists are kept, so the list does not grow forever.
    const next = [...dismissed.filter((id) => notices.some((n) => n.askId === id)), askId];
    setDismissed(next);
    window.localStorage.setItem(DISMISSED_KEY, JSON.stringify(next));
  };
  return (
    <section className="needs-you-connectors" aria-label="Notices from your cloud">
      {shown.map((n) => (
        <div key={n.askId} className="connector-request">
          <div className="connector-request-text">
            <div>
              <strong>{n.title}</strong>
            </div>
            <div className="settings-hint">From your cloud host. Settings → Cloud shows the limits, set in ~/.sideboard/cloud/stack.toml.</div>
          </div>
          <div className="connector-request-actions">
            <button type="button" onClick={() => dismiss(n.askId)}>
              Dismiss
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}
