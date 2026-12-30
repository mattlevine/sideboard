import { useState } from 'react';
import { scheduleBackoffMs, scheduleFailureStreak, scheduleStartFailureStreak } from '@sideboard/schedule-health';
import { CommandReports } from './CommandReports';
import { reloadCommandAutomations } from '../lib/command-automations-status';
import { errorText } from '../lib/ipc-error';
import { applySchedules, useFailingAutomations, type FailingAutomation } from '../lib/schedules-status';
import '../styles/connectors.css';

export { useFailingAutomations };

function words({ kind, row }: FailingAutomation): { title: string; hint: string } {
  if (kind === 'command' && row.waiting.count) {
    const many = row.waiting.count > 1 ? `${row.waiting.count} results, the newest below. ` : '';
    const title = row.waiting.latest?.cloud ? 'has a report from your cloud' : 'has output that reached no chat';
    return { title, hint: `${many}${row.waiting.latest?.reason ?? ''}` };
  }
  if (kind === 'command' && row.blocked) return { title: 'is not running', hint: row.blocked };
  if (kind === 'command' && row.chatGone) {
    return {
      title: 'has no chat to report to',
      hint: 'Its chat is archived or gone. It keeps running and its output waits here. Edit it to pick another.',
    };
  }
  // A command never waits. A prompt does only when it could not be sent or started.
  const waits = kind === 'prompt' && scheduleBackoffMs(scheduleStartFailureStreak(row)) > 0;
  const after = waits ? 'It now waits longer between tries until one starts.' : 'It keeps running on its schedule.';
  // A retry still running has cleared `lastError`: the last finished run still says why.
  const why = row.lastError ?? (kind === 'prompt' ? row.runs.find((run) => !run.running)?.error : null);
  return {
    title: `failed ${scheduleFailureStreak(row)} runs in a row`,
    hint: `${why ? `${why} ` : ''}${after}`,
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
  const dismiss = async (id: string) => {
    await window.sideboard.dismissCommandReports(id);
    await reloadCommandAutomations();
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
              {item.kind === 'command' && item.row.waiting.latest ? (
                <pre className="automation-report-text">{item.row.waiting.latest.text}</pre>
              ) : null}
              {item.kind === 'command' && item.row.waiting.count > 1 ? <CommandReports id={id} lastRunAt={item.row.lastRunAt} newest={item.row.waiting.latest?.id} /> : null}
              {error && error.id === id ? <div className="settings-error">{error.message}</div> : null}
            </div>
            <div className="connector-request-actions">
              {item.kind === 'command' && item.row.waiting.count ? (
                <button type="button" disabled={busy != null} onClick={() => void act(id, () => dismiss(id))}>
                  Dismiss
                </button>
              ) : null}
              {item.row.enabled ? (
                <button type="button" disabled={busy != null} onClick={() => void act(id, () => turnOff(item))}>
                  Turn off
                </button>
              ) : null}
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
