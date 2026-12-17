import { useState } from 'react';
import { scheduleFailureStreak } from '@sideboard/schedule-health';
import { errorText } from '../lib/ipc-error';
import { applySchedules, useFailingAutomations } from '../lib/schedules-status';
import '../styles/connectors.css';

export { useFailingAutomations };

/**
 * Automations that keep failing, above the Needs you inbox. Their automatic
 * runs already wait longer between tries; Run now tries once more, Turn off stops it.
 */
export function NeedsYouAutomations() {
  const automations = useFailingAutomations();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ id: string; message: string } | null>(null);
  if (automations.length === 0) return null;
  const act = async (id: string, run: () => Promise<unknown>) => {
    setBusy(id);
    setError(null);
    try {
      await run();
      applySchedules(await window.sideboard.listSchedules());
    } catch (err) {
      setError({ id, message: errorText(err) });
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="needs-you-connectors" aria-label="Automations that keep failing">
      {automations.map((row) => (
        <div key={row.id} className="connector-request">
          <div className="connector-request-text">
            <div>
              Automation <strong>{row.name}</strong> failed {scheduleFailureStreak(row)} runs in a row
            </div>
            <div className="settings-hint">
              {row.lastError ? `${row.lastError} ` : ''}It now waits longer between tries until a run succeeds.
            </div>
            {error && error.id === row.id ? <div className="settings-error">{error.message}</div> : null}
          </div>
          <div className="connector-request-actions">
            <button
              type="button"
              disabled={busy != null}
              onClick={() => void act(row.id, () => window.sideboard.updateSchedule(row.id, { enabled: false }))}
            >
              Turn off
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy != null}
              onClick={() => void act(row.id, () => window.sideboard.runSchedule(row.id))}
            >
              {busy === row.id ? 'Running…' : 'Run now'}
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}
