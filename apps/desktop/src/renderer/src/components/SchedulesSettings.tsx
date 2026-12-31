import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ScheduledTask, Thread } from '@sideboard-ai/core';
import { threadDisplayLabel } from '@sideboard/worktree-labels';
import { AutomationEditor } from './AutomationEditor';
import { useCloudPromptLines } from './ContinueInCloud';
import { CommandAutomationEditor } from './CommandAutomationEditor';
import { CommandAutomationRows } from './CommandAutomationRows';
import { commandFromPrompt, newCommand, type CommandEditing } from './command-form';
import {
  emptyForm,
  formFromScheduleThis,
  formFromTask,
  whenFromForm,
  type FormState,
} from './automation-form';
import {
  AUTOMATION_NESTED_ESCAPE_SELECTOR,
  automationEditorShouldCloseOnEscape,
} from '../lib/automation-escape';
import { formatNext, formatWhen } from '../lib/automation-format';
import {
  reloadCommandAutomations,
  useCommandAutomations,
  useCommandProposals,
  useRestorable,
} from '../lib/command-automations-status';
import type { ScheduleThisPrefill } from '../lib/schedule-this';
import { DEFAULTS_LOAD_ERROR, loadOrchestratorDefaults, type ThreadDefaults } from '../lib/thread-defaults';

export interface ScheduleThisRequest {
  nonce: number;
  prefill: ScheduleThisPrefill;
}

const FALLBACK_DEFAULTS: ThreadDefaults = {
  agent: 'claude',
  model: null,
  effort: 'high',
  fast: false,
  autonomy: 'full',
};

/** Settings → Agents could not be read: the form shows the last known defaults, so say so before Save. */
const DEFAULTS_NOT_LOADED_NOTE = `${DEFAULTS_LOAD_ERROR} Check the agent options before you save.`;

export function SchedulesSettings({
  scheduleRequest = null,
  onScheduleRequestConsumed,
  onOpenThread,
}: {
  scheduleRequest?: ScheduleThisRequest | null;
  onScheduleRequestConsumed?: () => void;
  onOpenThread?: (threadId: string) => Promise<void> | void;
}) {
  const [rows, setRows] = useState<ScheduledTask[]>([]);
  const cloudLines = useCloudPromptLines();
  const [targetThreads, setTargetThreads] = useState<Thread[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [defaults, setDefaults] = useState<ThreadDefaults>(FALLBACK_DEFAULTS);
  const [form, setForm] = useState<FormState>(emptyForm);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const commands = useCommandAutomations();
  const proposals = useCommandProposals();
  const restorable = useRestorable();
  const [commandEditing, setCommandEditing] = useState<CommandEditing | null>(null);
  const closeCommand = useCallback(() => setCommandEditing(null), []);
  const defaultsRef = useRef(defaults);
  defaultsRef.current = defaults;

  const reload = useCallback(async () => {
    const [schedules, threads] = await Promise.all([
      window.sideboard.listSchedules(),
      window.sideboard.getThreads(false),
    ]);
    setRows(schedules);
    setTargetThreads(
      threads
        .filter((t) => t.status !== 'archived')
        .sort((a, b) => {
          const ao = a.sourceType === 'orchestration' ? 0 : 1;
          const bo = b.sourceType === 'orchestration' ? 0 : 1;
          if (ao !== bo) return ao - bo;
          return threadDisplayLabel(a).localeCompare(threadDisplayLabel(b));
        }),
    );
  }, []);

  useEffect(() => {
    void reload().catch((err) => {
      setError(err instanceof Error ? err.message : String(err));
    });
    const off = window.sideboard.onSchedulesChanged(() => {
      void reload();
    });
    return off;
  }, [reload]);

  useEffect(() => {
    if (!scheduleRequest) return;
    const request = scheduleRequest;
    let cancelled = false;
    void (async () => {
      let note: string | null = null;
      const next = await loadOrchestratorDefaults().catch(() => {
        note = DEFAULTS_NOT_LOADED_NOTE;
        return defaultsRef.current;
      });
      if (cancelled) return;
      setDefaults(next);
      setEditingId(null);
      setForm(formFromScheduleThis(request.prefill, next));
      setShowForm(true);
      setError(note);
      onScheduleRequestConsumed?.();
    })();
    return () => {
      cancelled = true;
    };
  }, [scheduleRequest, onScheduleRequestConsumed]);

  function closeForm() {
    setShowForm(false);
    setEditingId(null);
    setError(null);
  }

  useEffect(() => {
    if (!showForm) return;
    const onKey = (event: KeyboardEvent) => {
      const nestedOverlayOpen = document.querySelector(AUTOMATION_NESTED_ESCAPE_SELECTOR) != null;
      if (!automationEditorShouldCloseOnEscape(event, { busy, nestedOverlayOpen })) return;
      closeForm();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showForm, busy]);

  const threadLabel = useMemo(() => {
    const map = new Map(targetThreads.map((t) => [t.id, threadDisplayLabel(t)]));
    return (id: string | null) => {
      if (!id) return 'New orchestration agent';
      return map.get(id) ?? `${id.slice(0, 8)}…`;
    };
  }, [targetThreads]);

  async function openCreate() {
    let note: string | null = null;
    const next = await loadOrchestratorDefaults().catch(() => {
      note = DEFAULTS_NOT_LOADED_NOTE;
      return defaults;
    });
    setDefaults(next);
    setEditingId(null);
    setForm(emptyForm(next));
    setShowForm(true);
    setError(note);
  }

  async function openEdit(row: ScheduledTask) {
    let note: string | null = null;
    const next = await loadOrchestratorDefaults().catch(() => {
      note = DEFAULTS_NOT_LOADED_NOTE;
      return defaults;
    });
    setDefaults(next);
    setEditingId(row.id);
    setForm(formFromTask(row, next));
    setShowForm(true);
    setError(note);
  }

  async function save(prompt: string) {
    setBusy(true);
    setError(null);
    try {
      const name = form.name.trim();
      const payload = {
        ...(name ? { name } : {}),
        prompt,
        when: whenFromForm(form),
        threadId: form.kind === 'ticket-assigned' ? null : form.threadId || null,
        projectPath: form.kind === 'ticket-assigned' || form.threadId ? null : form.projectPath || null,
        agent: form.agent,
        model: form.model,
        effort: form.effort,
        fast: form.fast,
        planMode: form.planMode,
        autonomy: form.autonomy,
        attachments: form.attachments,
        archiveChat: form.kind === 'ticket-assigned' ? false : form.archiveChat,
        enabled: form.enabled,
      };
      if (form.kind === 'ticket-assigned' && form.enabled) {
        await window.sideboard.updateAdvancedSettings({ ticketAssignOpensWorkspace: true });
      }
      if (editingId) await window.sideboard.updateSchedule(editingId, payload);
      else await window.sideboard.createSchedule(payload);
      if (form.kind === 'ticket-assigned' && !form.enabled) {
        const left = await window.sideboard.listSchedules();
        const still = left.some(
          (item: ScheduledTask) => item.when.kind === 'ticket-assigned' && item.enabled,
        );
        if (!still) {
          await window.sideboard.updateAdvancedSettings({ ticketAssignOpensWorkspace: false });
        }
      }
      closeForm();
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function runNow(id: string) {
    setBusy(true);
    setError(null);
    try {
      const row = await window.sideboard.runSchedule(id);
      if (row.lastError) setError(row.lastError);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function restore(id: string) {
    setBusy(true);
    setError(null);
    try {
      await window.sideboard.restoreAutomation(id);
      await Promise.all([reload(), reloadCommandAutomations()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function toggleEnabled(row: ScheduledTask) {
    setBusy(true);
    setError(null);
    try {
      const enablingTicket = row.when.kind === 'ticket-assigned' && !row.enabled;
      const disablingTicket = row.when.kind === 'ticket-assigned' && row.enabled;
      if (enablingTicket) {
        await window.sideboard.updateAdvancedSettings({ ticketAssignOpensWorkspace: true });
      }
      await window.sideboard.updateSchedule(row.id, { enabled: !row.enabled });
      if (disablingTicket) {
        const left = await window.sideboard.listSchedules();
        const still = left.some(
          (item: ScheduledTask) => item.when.kind === 'ticket-assigned' && item.enabled,
        );
        if (!still) {
          await window.sideboard.updateAdvancedSettings({ ticketAssignOpensWorkspace: false });
        }
      }
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function openRun(threadId: string) {
    if (!onOpenThread) return;
    setBusy(true);
    setError(null);
    try {
      await onOpenThread(threadId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setBusy(true);
    setError(null);
    try {
      const removing = rows.find((row) => row.id === id);
      await window.sideboard.deleteSchedule(id);
      if (removing?.when.kind === 'ticket-assigned') {
        const left = await window.sideboard.listSchedules();
        const still = left.some(
          (item: ScheduledTask) => item.when.kind === 'ticket-assigned' && item.enabled,
        );
        if (!still) {
          await window.sideboard.updateAdvancedSettings({ ticketAssignOpensWorkspace: false });
        }
      }
      if (editingId === id) closeForm();
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const empty = rows.length === 0 && commands.length === 0 && proposals.length === 0;
  const newCommandButton = (
    <button type="button" disabled={busy} onClick={() => setCommandEditing(newCommand())}>
      New command
    </button>
  );

  return (
    <div className={`settings-body${empty ? ' is-empty' : ''}`}>
      {error && !showForm && <div className="settings-error" style={{ margin: '0 0 12px' }}>{error}</div>}
      {empty ? (
        <div className="chat-empty">
          <div className="chat-empty-mark" aria-hidden>
            <span className="chat-empty-cube" />
          </div>
          <h3>No automations yet</h3>
          <p>
            Schedule a prompt or a command on a timer, or open a workspace when a ticket is
            assigned to you.
          </p>
          <div className="chat-empty-action">
            <button type="button" className="primary" disabled={busy} onClick={() => void openCreate()}>
              New automation
            </button>
            {newCommandButton}
          </div>
        </div>
      ) : (
      <div className="settings-section settings-section-card automations-list-card">
        <div className="automations-toolbar">
          {newCommandButton}
          <button type="button" className="primary" disabled={busy} onClick={() => void openCreate()}>
            New
          </button>
        </div>
        <p className="automation-runs-note">
          Each automation keeps its last 10 runs. History still keeps the last 5 archived chats. A
          sleeping Mac waits until wake, so a quiet stretch is not a failed run.
        </p>
        <div className="settings-history-list" role="list">
          <CommandAutomationRows
            rows={commands}
            proposals={proposals}
            restorable={restorable}
            chatLabel={threadLabel}
            onEdit={setCommandEditing}
            onOpenThread={onOpenThread}
          />
          {rows.map((row) => (
              <div
                key={row.id}
                className={`settings-history-row${editingId === row.id ? ' is-editing' : ''}`}
                role="listitem"
                aria-current={editingId === row.id ? 'true' : undefined}
              >
                <button
                  type="button"
                  className="settings-history-open"
                  onClick={() => void openEdit(row)}
                  title="Edit automation"
                >
                  <span className="settings-history-title">
                    {row.enabled ? row.name : `${row.name} (off)`}
                  </span>
                  <span className="settings-history-meta">
                    {row.when.kind === 'ticket-assigned' ? (
                      <>{formatWhen(row.when)} · opens a workspace</>
                    ) : (
                      <>
                        {formatWhen(row.when)} · {threadLabel(row.threadId)}
                        {!row.threadId && row.archiveChat === false ? ' · stays open' : ''}
                      </>
                    )}
                    {' · next '}
                    {formatNext(row.nextRunAt)}
                    {row.runs.length === 0 && row.lastError ? ` · ${row.lastError}` : ''}
                    {cloudLines[row.id] ? ` · ${cloudLines[row.id]}` : ''}
                  </span>
                </button>
                <button type="button" className="settings-history-restore" disabled={busy} onClick={() => void toggleEnabled(row)}>
                  {row.enabled ? 'Disable' : 'Enable'}
                </button>
                {restorable[row.id] && (
                  <button
                    type="button"
                    className="settings-history-restore"
                    disabled={busy}
                    title={`Go back to the previous ${restorable[row.id]} version`}
                    onClick={() => void restore(row.id)}
                  >
                    Restore
                  </button>
                )}
                <button type="button" className="settings-history-restore" disabled={busy} onClick={() => void runNow(row.id)}>
                  Run now
                </button>
                <button type="button" className="settings-history-restore" disabled={busy} onClick={() => void remove(row.id)}>
                  Delete
                </button>
                {row.runs.length > 0 && (
                  <ol className="automation-runs">
                    {row.runs.map((run, index) => (
                      <li key={`${run.at}-${index}`} className="automation-run">
                        <span className="automation-run-when">{formatNext(run.at)}</span>
                        {run.cloud ? <span>Cloud</span> : null}
                        <span className={run.error ? 'automation-run-bad' : 'automation-run-ok'}>
                          {run.running ? 'Running' : run.error ? 'Error' : 'Ran'}
                        </span>
                        {run.threadId ? (
                          <button
                            type="button"
                            className="automation-run-open"
                            disabled={busy}
                            onClick={() => void openRun(run.threadId!)}
                          >
                            Open chat
                          </button>
                        ) : (
                          <span>
                            {row.when.kind === 'ticket-assigned' ? 'No workspace' : 'No chat'}
                          </span>
                        )}
                        {run.error ? <span className="automation-run-error">{run.error}</span> : null}
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            ))}
        </div>
      </div>
      )}
      {commandEditing && (
        <CommandAutomationEditor editing={commandEditing} threads={targetThreads} onClose={closeCommand} />
      )}
      {showForm && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!busy) closeForm();
          }}
        >
          <div
            className="modal automations-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="automation-editor-title"
            onClick={(event) => event.stopPropagation()}
          >
            {error && <div className="settings-error">{error}</div>}
            <AutomationEditor
              form={form}
              setForm={setForm}
              busy={busy}
              editingId={editingId}
              threads={targetThreads}
              onSave={save}
              onCancel={closeForm}
              onError={setError}
              onMakeCommand={() => {
                const task = rows.find((row) => row.id === editingId);
                if (!task) return;
                closeForm();
                setCommandEditing(commandFromPrompt(task));
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
}
