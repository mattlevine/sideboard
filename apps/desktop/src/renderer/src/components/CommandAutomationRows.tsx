import { useState } from 'react';
import type { CommandAutomationView, CommandProposal } from '@sideboard-ai/core';
import { formatNext, formatWhen } from '../lib/automation-format';
import { reloadCommandAutomations } from '../lib/command-automations-status';
import { errorText } from '../lib/ipc-error';
import { CommandReports } from './CommandReports';
import { editCommand, reviewProposal, type CommandEditing } from './command-form';

/** Command automations in the Automations list, with agent proposals above them. */
export function CommandAutomationRows({
  rows,
  proposals,
  chatLabel,
  onEdit,
  onOpenThread,
}: {
  rows: CommandAutomationView[];
  proposals: CommandProposal[];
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
      {proposals.map((proposal) => (
        <div key={proposal.id} className="settings-history-row automation-proposal" role="listitem">
          <div className="automation-proposal-text">
            <span className="settings-history-title">Proposed by an agent: {proposal.name}</span>
            <span className="settings-history-meta">
              {formatWhen(proposal.when)} · {proposal.cwd} · would report to {proposal.threadId ? chatLabel(proposal.threadId) : 'a chat you pick'}
            </span>
            <code className="automation-command">{proposal.command}</code>
          </div>
          <button type="button" className="settings-history-restore" disabled={busy} onClick={() => onEdit(reviewProposal(proposal))}>
            Review
          </button>
          <button
            type="button"
            className="settings-history-restore"
            disabled={busy}
            onClick={() => void act(() => window.sideboard.dismissCommandProposal(proposal.id))}
          >
            Dismiss
          </button>
        </div>
      ))}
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
          <CommandReports id={row.id} lastRunAt={row.lastRunAt} />
          {row.runs.length > 0 && (
            <ol className="automation-runs">
              {row.runs.map((run, index) => (
                <li key={`${run.at}-${index}`} className="automation-run">
                  <span className="automation-run-when">{formatNext(run.at)}</span>
                  <span className={run.error ? 'automation-run-bad' : 'automation-run-ok'}>
                    {run.error ? 'Error' : run.threadId === 'needs-you' ? 'In Needs you' : run.threadId ? 'Reported' : 'OK'}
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
