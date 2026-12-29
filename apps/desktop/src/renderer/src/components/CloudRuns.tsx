import { useCallback, useEffect, useRef, useState } from 'react';
import type { CloudRunsDraft, CloudRunsView } from '@sideboard-ai/core';
import { errorText } from '../lib/ipc-error';
import { CloudResponder } from './CloudResponder';
import { cloudRunsDraft, cloudRunsForm, type CloudRunsFormState } from './cloud-runs-form';

/**
 * What a command automation needs to run in the person's cloud while this Mac
 * is off (docs/system/cloud-automations-grant.md). Shown only when the cloud
 * host can run automations. Approve asks once more in a native dialog listing
 * everything that will be copied.
 */
export function CloudRuns({ id }: { id: string }) {
  const [view, setView] = useState<CloudRunsView | null>(null);
  const [form, setForm] = useState<CloudRunsFormState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The approval the form was filled from: a refresh never overwrites typing. */
  const filled = useRef<string | null>(null);

  const load = useCallback(async () => {
    const next = (await window.sideboard.getCloudRuns?.(id)) ?? null;
    setView(next);
    const from = next ? `${next.id}:${next.approvedAt ?? 0}` : null;
    if (next && filled.current !== from) {
      filled.current = from;
      setForm(cloudRunsForm(next.draft));
    }
  }, [id]);

  useEffect(() => {
    const refresh = () => void load().catch((err) => setError(errorText(err)));
    refresh();
    const offs = [window.sideboard.onCloudChanged?.(refresh), window.sideboard.onSchedulesChanged?.(refresh)];
    return () => offs.forEach((off) => off?.());
  }, [load]);

  if (!view || !form) return null;
  const patch = (next: Partial<CloudRunsFormState>) => setForm((f) => (f ? { ...f, ...next } : f));
  const supabase = view.keyNames.includes('SUPABASE_ACCESS_TOKEN');
  const vercel = view.keyNames.includes('VERCEL_TOKEN');
  // The person should look at these.
  const wrong = view.state === 'behind' || view.state === 'not-ready' || view.state === 'failed' || view.state === 'unreached';

  async function act(run: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await run();
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const text = (label: string, key: keyof CloudRunsFormState, placeholder: string, hint?: string) => (
    <label className="settings-field">
      {label}
      <input
        className="settings-history-search automation-command-input"
        value={String(form[key])}
        onChange={(e) => patch({ [key]: e.target.value })}
        placeholder={placeholder}
        spellCheck={false}
      />
      {hint ? <span className="settings-hint">{hint}</span> : null}
    </label>
  );

  return (
    <section className="automations-editor automation-cloud-runs" aria-labelledby="cloud-runs-title">
      <h3 id="cloud-runs-title">Cloud runs</h3>
      <p className="settings-hint">
        Your cloud runs this while the Mac is off. It gets only the files named here and this automation’s own
        keys. This applies to the automation as saved.
      </p>
      <p className="settings-hint">
        The cloud’s machine has Python, Node and the Vercel CLI, with no pip or npm packages, and its clock is UTC
        unless the command sets TZ.
      </p>
      <div className={view.state === 'ready' ? 'automation-run-ok' : wrong ? 'settings-error' : 'settings-hint'} role="status">
        {view.status}
      </div>
      {view.changes.length ? (
        <div className="automation-changes">
          Changed since you approved. Your cloud keeps running what you approved until you approve again.
          <ul>
            {view.changes.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {view.warnings.map((warning) => (
        <div key={warning.key} className="settings-error">
          {warning.key} {warning.days > 0 ? `expires in ${warning.days} days` : 'has expired'} ({warning.expires}).
        </div>
      ))}
      {error && <div className="settings-error">{error}</div>}
      <label className="settings-field">
        Source files
        <textarea
          className="settings-history-search automation-command-input"
          value={form.sourceFiles}
          onChange={(e) => patch({ sourceFiles: e.target.value })}
          placeholder="check.py, one per line"
          spellCheck={false}
          rows={3}
        />
        <span className="settings-hint">
          Each file the command reads, under your home folder. No folders, patterns or links. Later edits to
          these files go to your cloud on their own.
        </span>
      </label>
      {view.stateFiles.length ? (
        <p className="settings-hint">State files, copied too: {view.stateFiles.join(', ')}</p>
      ) : null}
      {view.keyNames.map((key) => (
        <label key={key} className="settings-field">
          {key} expires on
          <input
            className="settings-history-search"
            type="date"
            value={form.keyExpiry[key] ?? ''}
            onChange={(e) => patch({ keyExpiry: { ...form.keyExpiry, [key]: e.target.value } })}
          />
        </label>
      ))}
      {supabase ? (
        <>
          {text('Supabase projects', 'supabaseProjects', 'project ref, comma separated')}
          {text(
            'Setting fields it may read (optional)',
            'supabaseFields',
            'field names, comma separated',
            'A project setting is cut to these fields.',
          )}
          {text('Longest Supabase time window (minutes)', 'supabaseWindow', '60')}
        </>
      ) : null}
      {vercel ? (
        <>
          {text('Vercel team id', 'vercelTeam', 'team_…')}
          {text(
            'Vercel project ids',
            'vercelProjects',
            'prj_…, comma separated',
            'It may look up and query these. A platform query over the whole team still covers every project in it.',
          )}
          {text('Longest Vercel time window (minutes)', 'vercelWindow', '60')}
        </>
      ) : null}
      {text('Requests in one run, at most', 'maxRequests', '20')}
      <label className="settings-check-row">
        <input type="checkbox" checked={form.safeToRunTwice} onChange={(e) => patch({ safeToRunTwice: e.target.checked })} />
        It only reads and reports, so running it twice is safe
      </label>
      <div className="settings-actions">
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() => void act(() => window.sideboard.approveCloudRuns(id, cloudRunsDraft(form, view.keyNames) as CloudRunsDraft))}
        >
          {view.approvedAt ? 'Review and approve again' : 'Review and approve'}
        </button>
        {view.approvedAt ? (
          <button type="button" disabled={busy} onClick={() => void act(() => window.sideboard.stopCloudRuns(id))}>
            Stop cloud runs
          </button>
        ) : null}
      </div>
      {view.approvedAt ? <CloudResponder id={id} /> : <p className="settings-hint">A responder can be set up once cloud runs are approved.</p>}
    </section>
  );
}
