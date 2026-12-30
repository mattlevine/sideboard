import { useCallback, useEffect, useRef, useState } from 'react';
import type { Thread } from '@sideboard-ai/core';
import { pathOutsideProject, projectNamedIn, type AutomationProjectChoice } from '../lib/automation-project';
import type { FormState } from './automation-form';

/**
 * The project the person's cloud checks out when it runs a prompt automation
 * (docs/system/cloud-automations-prompts.md). It changes nothing about the run
 * on this Mac, so it shows only when the cloud host can run prompt automations.
 */
export function AutomationProject({
  form,
  setForm,
  threads,
  editingId,
}: {
  form: FormState;
  setForm: (next: FormState | ((form: FormState) => FormState)) => void;
  threads: Thread[];
  editingId: string | null;
}) {
  const [projects, setProjects] = useState<AutomationProjectChoice[] | null>(null);
  /** The person picked: nothing is filled in after that. */
  const picked = useRef(false);
  const opened = useRef(form.prompt);

  const load = useCallback(async () => {
    setProjects((await window.sideboard.listAutomationProjects?.()) ?? null);
  }, []);

  useEffect(() => {
    const refresh = () => void load().catch(() => setProjects(null));
    refresh();
    return window.sideboard.onCloudChanged?.(refresh);
  }, [load]);

  // A prompt that names a path inside a project suggests it: a new automation,
  // or a saved one whose prompt is being changed.
  const fresh = editingId === null || form.prompt !== opened.current;
  useEffect(() => {
    if (!projects || picked.current || !fresh || form.projectPath || form.threadId) return;
    const named = projectNamedIn(form.prompt, projects);
    if (named) setForm((f) => ({ ...f, projectPath: named }));
  }, [projects, fresh, form.prompt, form.projectPath, form.threadId, setForm]);

  if (!projects || form.kind === 'ticket-assigned') return null;

  const chatRepo = threads.find((t) => t.id === form.threadId)?.repoPath ?? '';
  const chosen = form.threadId ? (projects.some((p) => p.path === chatRepo) ? chatRepo : '') : form.projectPath;
  const outside = chosen ? pathOutsideProject(form.prompt, chosen) : null;

  return (
    <label className="settings-field">
      Project
      <select
        className="settings-select"
        value={chosen}
        disabled={Boolean(form.threadId)}
        onChange={(e) => {
          picked.current = true;
          setForm((f) => ({ ...f, projectPath: e.target.value }));
        }}
      >
        <option value="">None</option>
        {chosen && !projects.some((p) => p.path === chosen) ? <option value={chosen}>{chosen}</option> : null}
        {projects.map((p) => (
          <option key={p.path} value={p.path}>
            {p.name}
          </option>
        ))}
      </select>
      <span className="settings-hint">
        {form.threadId ? 'The chat’s project. ' : ''}What your cloud checks out if it runs this. The run on this Mac
        does not change.
      </span>
      {outside ? <span className="settings-hint">Your cloud won’t have this: {outside}</span> : null}
    </label>
  );
}
