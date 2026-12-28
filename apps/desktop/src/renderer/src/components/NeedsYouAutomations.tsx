import { useState } from 'react';
import { scheduleFailureStreak } from '@sideboard/schedule-health';
import { reloadCommandAutomations } from '../lib/command-automations-status';
import { errorText } from '../lib/ipc-error';
import { applySchedules, useFailingAutomations, type FailingAutomation } from '../lib/schedules-status';
import '../styles/connectors.css';

export { useFailingAutomations };

function words({ kind, row }: FailingAutomation): { title: string; hint: string } {
  if (kind === 'command' && row.blocked) return { title: 'is not running', hint: row.blocked };
  const after =
    kind === 'command' ? 'It keeps running on its schedule.' : 'It now waits longer between tries until a run succeeds.';
  return {
    title: `failed ${scheduleFailureStreak(row)} runs in a row`,
    hint: `${row.lastError ? `${row.lastError} ` : ''}${after}`,
  };
}

/**
 * Automations that keep failing, above the Needs you inbox. Run now tries once
 * more, Turn off stops it. A command automation asks before turning off.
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
    } catch (err) {
      setError({ id, message: errorText(err) });
    } finally {
      setBusy(null);
    }
  };
  const turnOff = async ({ kind, row }: FailingAutomation) => {
    if (kind === 'command') {
      await window.sideboard.setCommandAutomationEnabled(row.id, false);
      return reloadCommandAutomations();
    }
    await window.sideboard.updateSchedule(row.id, { enabled: false });
    applySchedules(await window.sideboard.listSchedules());
  };
  const runNow = async ({ kind, row }: FailingAutomation) => {
    if (kind === 'command') {
      await window.sideboard.runCommandAutomation(row.id);
      return reloadCommandAutomations();
    }
    await window.sideboard.runSchedule(row.id);
    applySchedules(await window.sideboard.listSchedules());
  };
  return (
    <section className="needs-you-connectors" aria-label="Automations that keep failing">
      {automations.map((item) => {
        const { title, hint } = words(item);
        const id = item.row.id;
        return (
          <div key={id} className="connector-request">
            <div className="connector-request-text">
              <div>
                Automation <strong>{item.row.name}</strong> {title}
              </div>
              <div className="settings-hint">{hint}</div>
              {error && error.id === id ? <div className="settings-error">{error.message}</div> : null}
            </div>
            <div className="connector-request-actions">
              <button type="button" disabled={busy != null} onClick={() => void act(id, () => turnOff(item))}>
                Turn off
              </button>
              <button type="button" className="primary" disabled={busy != null} onClick={() => void act(id, () => runNow(item))}>
                {busy === id ? 'Running…' : 'Run now'}
              </button>
            </div>
          </div>
        );
      })}
    </section>
  );
}
