import { useEffect, useState } from 'react';

type ListenerRow = {
  id: string;
  repoPath: string;
  workspaceName: string;
  scriptPath: string;
  enabled: boolean;
};

/**
 * Person enables each discovered `.sideboard/listeners/<id>/run`. Agents write
 * the script; they cannot flip these switches (no MCP enable tool).
 */
export function RepoListenersSetting(props: {
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setError: (message: string | null) => void;
}) {
  const [rows, setRows] = useState<ListenerRow[]>([]);

  useEffect(() => {
    void window.sideboard
      .listRepoListeners()
      .then(setRows)
      .catch((err: unknown) => {
        props.setError(err instanceof Error ? err.message : String(err));
      });
    // Mount-only load; toggles refresh via setRepoListenerEnabled.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Settings open
  }, []);

  async function toggle(row: ListenerRow) {
    props.setBusy(true);
    props.setError(null);
    try {
      const next = await window.sideboard.setRepoListenerEnabled(
        row.repoPath,
        row.id,
        !row.enabled,
      );
      setRows(next);
    } catch (err) {
      props.setError(err instanceof Error ? err.message : String(err));
    } finally {
      props.setBusy(false);
    }
  }

  return (
    <div className="settings-section">
      <div className="settings-section-title">Repo listeners</div>
      <p className="settings-hint">
        Scripts under <code>.sideboard/listeners/&lt;id&gt;/run</code> in a registered
        project. Each stdout line queues an information-only wake on the orchestrator.
        Only you can turn a listener on — agents write the script, they do not enable it.
        Sideboard must be running.
      </p>
      {rows.length === 0 ? (
        <p className="settings-hint">No listeners discovered in registered projects.</p>
      ) : (
        rows.map((row) => (
          <div className="settings-toggle-row" key={`${row.repoPath}#${row.id}`}>
            <div>
              <div className="settings-section-title">
                {row.workspaceName} / {row.id}
              </div>
              <p className="settings-hint">
                <code>{row.scriptPath}</code>
              </p>
            </div>
            <button
              type="button"
              className={`settings-switch${row.enabled ? ' on' : ''}`}
              role="switch"
              aria-checked={row.enabled}
              aria-label={`Enable listener ${row.workspaceName} ${row.id}`}
              disabled={props.busy}
              onClick={() => void toggle(row)}
            >
              <span className="settings-switch-knob" />
            </button>
          </div>
        ))
      )}
    </div>
  );
}
