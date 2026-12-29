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
export function NeedsYouCloudSetup({ workspaceId, setup, machine, onDone, bare }: { workspaceId: string; setup: string | null; machine: string | null; onDone: () => void; /** The state is said by whatever holds this: the button and what it answers only. */ bare?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const label = setupLabel(setup);
  // A finished setup leaves nothing to do, and would sit above the composer of every chat the cloud runs.
  if (!label || setup === 'setup-done') return null;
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
      {bare ? null : <span>{label}</span>}
      {/* A machine that stopped while setting up can still be told to start over. */}
      {setup === 'setup-running' && machine === 'started' ? null : (
        <button type="button" className="cloud-setup-again" disabled={busy} onClick={run}>
          Run setup again
        </button>
      )}
      {message ? <span>{message}</span> : null}
    </div>
  );
}
