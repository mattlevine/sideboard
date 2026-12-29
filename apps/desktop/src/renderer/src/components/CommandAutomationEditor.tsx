import { useEffect, useState } from 'react';
import type { Thread } from '@sideboard-ai/core';
import { threadDisplayLabel } from '@sideboard/worktree-labels';
import { errorText } from '../lib/ipc-error';
import { reloadCommandAutomations } from '../lib/command-automations-status';
import { CadenceFields } from './CadenceFields';
import { CloudRuns } from './CloudRuns';
import { CommandKeys } from './CommandKeys';
import {
  COMMAND_EVERY_OPTIONS,
  draftFromCommandForm,
  type CommandEditing,
  type CommandFormState,
} from './command-form';

/**
 * Create or change a command automation. Save asks once more in a native
 * dialog showing exactly what will run; cancelling there keeps the editor open.
 */
export function CommandAutomationEditor({
  editing,
  threads,
  onClose,
}: {
  editing: CommandEditing;
  threads: Thread[];
  onClose: () => void;
}) {
  const [form, setForm] = useState<CommandFormState>(editing.form);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const patch = (next: Partial<CommandFormState>) => setForm((f) => ({ ...f, ...next }));
  const chatListed = threads.some((t) => t.id === form.threadId);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const draft = draftFromCommandForm(form);
      const { saved } = await window.sideboard.saveCommandAutomation(draft, editing.id, editing.proposalId);
      if (saved) {
        await reloadCommandAutomations();
        onClose();
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={() => (busy ? undefined : onClose())}>
      <div
        className="modal automations-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="command-editor-title"
        onClick={(event) => event.stopPropagation()}
      >
        {error && <div className="settings-error">{error}</div>}
        <div className="automations-editor">
          <h3 id="command-editor-title">
            {editing.fromPrompt ? 'Change to a command' : editing.id ? 'Edit command automation' : 'New command automation'}
          </h3>
          {editing.changes?.length ? (
            <div className="automation-changes">
              An agent proposes these changes. Nothing changes until you save.
              <ul>
                {editing.changes.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <p className="settings-hint">
            Runs a command on a schedule with no model. Quiet means exit 0 and one line that is OK or
            starts with “OK ”. Anything else goes to the chat you pick. A crash or a time limit is
            retried once.
          </p>
          <label className="settings-field">
            Command
            <textarea
              className="settings-history-search automation-command-input"
              value={form.command}
              onChange={(e) => patch({ command: e.target.value })}
              placeholder="python3 check.py"
              spellCheck={false}
              rows={2}
            />
            <span className="settings-hint">
              A program and its arguments. There is no shell, so no pipes or $VARIABLES: put those in a
              script. Python needs -u, or what it printed is lost if it is killed.
            </span>
          </label>
          <label className="settings-field">
            Working folder
            <input
              className="settings-history-search automation-command-input"
              value={form.cwd}
              onChange={(e) => patch({ cwd: e.target.value })}
              placeholder="~/scripts"
              spellCheck={false}
            />
          </label>
          <label className="settings-field">
            State files (optional)
            <textarea
              className="settings-history-search automation-command-input automation-state-input"
              value={form.stateFiles}
              onChange={(e) => patch({ stateFiles: e.target.value })}
              placeholder="progress.json, one per line"
              spellCheck={false}
              rows={1}
            />
            <span className="settings-hint">
              What the command writes to remember what it has seen. They are put back after a crash, a time
              limit, or a result that could not be delivered, so nothing is marked seen and lost.
            </span>
          </label>
          <label className="settings-field">
            Variables (optional, not secret)
            <textarea
              className="settings-history-search automation-command-input automation-state-input"
              value={form.variables}
              onChange={(e) => patch({ variables: e.target.value })}
              placeholder="NAME=value, one per line"
              spellCheck={false}
              rows={1}
            />
          </label>
          <CommandKeys keys={form.keys} onChange={(keys) => patch({ keys })} />
          <label className="settings-field">
            Send output to
            <select
              className="settings-select"
              value={form.threadId}
              onChange={(e) => patch({ threadId: e.target.value })}
            >
              <option value="">Pick a chat</option>
              {form.threadId && !chatListed && <option value={form.threadId}>Archived or missing chat</option>}
              {threads.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.sourceType === 'orchestration'
                    ? `${threadDisplayLabel(t)} (orchestration)`
                    : threadDisplayLabel(t)}
                </option>
              ))}
            </select>
          </label>
          <label className="settings-field">
            Cadence
            <select
              className="settings-select"
              value={form.kind}
              onChange={(e) => patch({ kind: e.target.value as CommandFormState['kind'] })}
            >
              <option value="every">Every interval</option>
              <option value="weekly">Days at a time</option>
              <option value="cron">Cron</option>
              <option value="once">Once at a datetime</option>
            </select>
          </label>
          <CadenceFields form={form} everyOptions={COMMAND_EVERY_OPTIONS} onChange={patch} />
          <div className="automations-field-row">
            <label className="settings-field">
              Time limit (minutes)
              <input
                className="settings-history-search"
                type="number"
                min={1}
                max={60}
                value={form.timeoutMinutes}
                onChange={(e) => patch({ timeoutMinutes: e.target.value })}
              />
            </label>
            <label className="settings-field">
              Name
              <input
                className="settings-history-search"
                value={form.name}
                onChange={(e) => patch({ name: e.target.value })}
                placeholder="Optional — defaults to the command"
              />
            </label>
          </div>
          <label className="settings-check-row">
            <input type="checkbox" checked={form.enabled} onChange={(e) => patch({ enabled: e.target.checked })} />
            Enabled
          </label>
          <p className="settings-hint">
            It runs with the shell environment of the chat you pick, without your shell profile. Save
            again after adding a Settings → Environment key the command needs.
          </p>
          <div className="settings-actions command-editor-actions">
            <button type="button" className="primary" disabled={busy} onClick={() => void save()}>
              Review and save
            </button>
            <button type="button" disabled={busy} onClick={onClose}>
              Cancel
            </button>
          </div>
        </div>
        {editing.id && !editing.fromPrompt ? <CloudRuns id={editing.id} /> : null}
      </div>
    </div>
  );
}
