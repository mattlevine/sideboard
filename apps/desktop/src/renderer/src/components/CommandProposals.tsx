import type { CommandAutomationView, CommandProposalView } from '@sideboard-ai/core';
import { formatWhen } from '../lib/automation-format';
import { reviewProposal, type CommandEditing } from './command-form';

/** What agents suggest. Nothing here has happened: each needs the person. */
export function CommandProposals({
  proposals,
  rows,
  chatLabel,
  busy,
  act,
  onEdit,
}: {
  proposals: CommandProposalView[];
  rows: CommandAutomationView[];
  chatLabel: (id: string) => string;
  busy: boolean;
  act: (run: () => Promise<unknown>) => Promise<void>;
  onEdit: (editing: CommandEditing) => void;
}) {
  return (
    <>
      {proposals.map((proposal) => {
        const { kind, targetId, targetName, draft, lines } = proposal;
        const gone = Boolean(targetId) && !targetName;
        const row = rows.find((item) => item.id === targetId);
        // Pause and resume need no editor: the dialog says it all.
        const onlyEnabled = kind === 'change' && Object.keys(proposal.changes).join() === 'enabled';
        const title = gone
          ? 'An agent proposed a change to an automation that is gone'
          : kind === 'create'
            ? `Proposed by an agent: ${draft.name}`
            : `An agent proposes ${kind === 'delete' ? 'deleting' : 'changing'} ${targetName}`;
        const confirm = () => {
          if (kind === 'delete') return window.sideboard.deleteCommandAutomation(targetId!, proposal.id);
          return window.sideboard.setCommandAutomationEnabled(targetId!, proposal.changes.enabled === true, proposal.id);
        };
        return (
          <div key={proposal.id} className="settings-history-row automation-proposal" role="listitem">
            <div className="automation-proposal-text">
              <span className="settings-history-title">{title}</span>
              {kind === 'create' && draft.when ? (
                <span className="settings-history-meta">
                  {formatWhen(draft.when)} · {draft.cwd} · would report to{' '}
                  {draft.threadId ? chatLabel(draft.threadId) : 'a chat you pick'}
                </span>
              ) : null}
              {lines.map((line) => (
                <span key={line} className="settings-history-meta">
                  {line}
                </span>
              ))}
              {kind === 'create' ? <code className="automation-command">{draft.command}</code> : null}
            </div>
            {!gone && (
              <button
                type="button"
                className="settings-history-restore"
                disabled={busy}
                onClick={() =>
                  kind === 'delete' || onlyEnabled ? void act(confirm) : onEdit(reviewProposal(proposal, row))
                }
              >
                {kind === 'delete' ? 'Delete' : onlyEnabled ? 'Confirm' : 'Review'}
              </button>
            )}
            <button
              type="button"
              className="settings-history-restore"
              disabled={busy}
              onClick={() => void act(() => window.sideboard.dismissCommandProposal(proposal.id))}
            >
              Dismiss
            </button>
          </div>
        );
      })}
    </>
  );
}
