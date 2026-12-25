import { useState } from 'react';

/** The row's setup state, as it reads. Null: this workspace has run no setup. */
export function setupLabel(setup: string | null): string | null {
  if (setup === 'setup-running') return 'Setting up';
  if (setup === 'setup-done') return 'Set up';
  if (setup === 'setup-failed') return 'Setup failed';
  if (setup === 'setup-timed-out') return 'Setup timed out';
  return null;
}

/** A cloud workspace's repo setup, and **Run setup again** (docs/system/self-hosted-cloud.md §25.4, C5). */
export function NeedsYouCloudSetup({ workspaceId, setup, onDone }: { workspaceId: string; setup: string | null; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const label = setupLabel(setup);
  if (!label) return null;
  const run = () => {
    setBusy(true);
    void window.sideboard
      .runCloudSetup(workspaceId)
      .then((result) => setMessage(result.ok ? null : result.message))
      .catch(() => setMessage('That did not work. Try again.'))
      .finally(() => {
        setBusy(false);
        onDone();
      });
  };
  return (
    <div className="cloud-setup settings-hint">
      <span>{label}</span>
      {setup === 'setup-running' ? null : (
        <button type="button" className="cloud-setup-again" disabled={busy} onClick={run}>
          Run setup again
        </button>
      )}
      {message ? <span>{message}</span> : null}
    </div>
  );
}
