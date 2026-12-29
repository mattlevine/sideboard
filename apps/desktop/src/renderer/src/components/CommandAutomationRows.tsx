import { useState } from 'react';
import type { CommandAutomationView, CommandProposalView } from '@sideboard-ai/core';
import { formatNext, formatWhen } from '../lib/automation-format';
import { reloadCommandAutomations } from '../lib/command-automations-status';
import { errorText } from '../lib/ipc-error';
import { CommandProposals } from './CommandProposals';
import { CommandReports } from './CommandReports';
import { editCommand, type CommandEditing } from './command-form';

/** Command automations in the Automations list, with agent proposals above them. */
export function CommandAutomationRows({
  rows,
  proposals,
  restorable,
  chatLabel,
  onEdit,
  onOpenThread,
}: {
  rows: CommandAutomationView[];
  proposals: CommandProposalView[];
  /** Automations with a previous version, and what kind it is. */
  restorable: Record<string, 'command' | 'prompt'>;
  chatLabel: (id: string) => string;
  onEdit: (editing: CommandEditing) => void;
  onOpenThread?: (threadId: string) => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function act(run: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await run();
      await reloadCommandAutomations();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {error && <div className="settings-error">{error}</div>}
      <CommandProposals
        proposals={proposals}
        rows={rows}
        chatLabel={chatLabel}
        busy={busy}
        act={act}
        onEdit={onEdit}
      />
      {rows.map((row) => (
        <div key={row.id} className="settings-history-row" role="listitem">
          <button type="button" className="settings-history-open" onClick={() => onEdit(editCommand(row))} title="Edit automation">
            <span className="settings-history-title">{row.enabled ? row.name : `${row.name} (off)`}</span>
            <span className="settings-history-meta">
              {formatWhen(row.when)} · command, no model · reports to{' '}
              {row.chatGone ? 'Needs you (its chat is gone)' : chatLabel(row.threadId)}
              {row.running ? ' · running' : row.enabled && row.nextRunAt ? ` · next ${formatNext(row.nextRunAt)}` : ''}
            </span>
            <code className="automation-command">{row.command}</code>
            {row.blocked && <span className="automation-run-bad">{row.blocked}</span>}
          </button>
          <button
            type="button"
            className="settings-history-restore"
            disabled={busy}
            onClick={() => void act(() => window.sideboard.setCommandAutomationEnabled(row.id, !row.enabled))}
          >
            {row.enabled ? 'Disable' : 'Enable'}
          </button>
          {restorable[row.id] && (
            <button
              type="button"
              className="settings-history-restore"
              disabled={busy || row.running}
              title={`Go back to the previous ${restorable[row.id]} version`}
              onClick={() => void act(() => window.sideboard.restoreAutomation(row.id))}
            >
              Restore
            </button>
          )}
          <button
            type="button"
            className="settings-history-restore"
            disabled={busy || row.running}
            onClick={() => void act(() => window.sideboard.runCommandAutomation(row.id))}
          >
            {row.running ? 'Running…' : 'Run now'}
          </button>
          <button
            type="button"
            className="settings-history-restore"
            disabled={busy}
            onClick={() => void act(() => window.sideboard.deleteCommandAutomation(row.id))}
          >
            Delete
          </button>
          <CommandReports id={row.id} lastRunAt={row.lastRunAt} newest={row.waiting.latest?.id} />
          {row.runs.length > 0 && (
            <ol className="automation-runs">
              {row.runs.map((run, index) => (
                <li key={`${run.at}-${index}`} className="automation-run">
                  <span className="automation-run-when">{formatNext(run.at)}</span>
                  {run.cloud && <span className="settings-hint">Cloud</span>}
                  <span className={run.error ? 'automation-run-bad' : 'automation-run-ok'}>
                    {run.error ? 'Error' : run.threadId === 'needs-you' ? 'In Needs you' : run.threadId || run.alert ? 'Reported' : 'OK'}
                  </span>
                  {run.threadId && run.threadId !== 'needs-you' && (
                    <button
                      type="button"
                      className="automation-run-open"
                      disabled={busy || !onOpenThread}
                      onClick={() => void act(async () => onOpenThread?.(run.threadId!))}
                    >
                      Open chat
                    </button>
                  )}
                  {run.error && <span className="automation-run-error">{run.error}</span>}
                </li>
              ))}
            </ol>
          )}
        </div>
      ))}
    </>
  );
}
