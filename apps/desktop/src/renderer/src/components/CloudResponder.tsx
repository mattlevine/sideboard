import { useCallback, useEffect, useRef, useState } from 'react';
import type { CloudResponderView } from '@sideboard-ai/core';
import { errorText } from '../lib/ipc-error';
import {
  blankKey,
  keyNames,
  MODEL_KEY,
  newTool,
  responderDraft,
  responderForm,
  TOOL_KINDS,
  type KeyForm,
  type ResponderForm,
  type ToolKind,
} from './cloud-responder-form';
import { CloudResponderTool } from './CloudResponderTool';

/**
 * What an AI in the person's cloud may do about an automation's alert
 * (docs/system/cloud-automations-responder-setup.md). Part of Cloud runs.
 * Approve asks once more in a native dialog listing everything.
 */
export function CloudResponder({ id }: { id: string }) {
  const [view, setView] = useState<CloudResponderView | null>(null);
  const [form, setForm] = useState<ResponderForm | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The approval the form was filled from: a refresh never overwrites typing. */
  const filled = useRef<string | null>(null);

  const load = useCallback(async () => {
    const next = (await window.sideboard.getCloudResponder?.(id)) ?? null;
    setView(next);
    const from = next ? `${next.id}:${next.approvedAt ?? 0}` : null;
    if (next && filled.current !== from) {
      filled.current = from;
      // Also drops the typed key values once they are approved.
      setForm(responderForm(next.draft));
      setOpen(next.approvedAt !== null);
    }
  }, [id]);

  useEffect(() => {
    const refresh = () => void load().catch((err) => setError(errorText(err)));
    refresh();
    const offs = [window.sideboard.onCloudChanged?.(refresh), window.sideboard.onSchedulesChanged?.(refresh)];
    return () => offs.forEach((off) => off?.());
  }, [load]);

  if (!view || !form) return null;
  const patch = (next: Partial<ResponderForm>) => setForm((f) => (f ? { ...f, ...next } : f));
  const patchKey = (name: string, next: Partial<KeyForm>) =>
    setForm((f) => (f ? { ...f, keys: { ...f.keys, [name]: { ...blankKey, ...f.keys[name], ...next } } } : f));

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

  const list = (label: string, key: 'addresses' | 'accounts' | 'protectedKeys', placeholder: string) => (
    <label className="settings-field">
      {label}
      <textarea
        className="settings-history-search automation-command-input automation-state-input"
        value={form[key]}
        onChange={(e) => patch({ [key]: e.target.value })}
        placeholder={placeholder}
        spellCheck={false}
        rows={2}
      />
    </label>
  );

  return (
    <div className="automations-editor automation-responder">
      <h3>Responder</h3>
      <p className="settings-hint">
        When a cloud run is not quiet, an AI in your cloud can read the output and respond, using only what you set
        here. The alert still reaches your phone.
      </p>
      <div className={view.state === 'ready' ? 'automation-run-ok' : view.state === 'not-ready' ? 'settings-error' : 'settings-hint'} role="status">
        {view.status}
      </div>
      {view.warnings.map((warning) => (
        <div key={warning.key} className="settings-error">
          {warning.key} {warning.days > 0 ? `expires in ${warning.days} days` : 'has expired'} ({warning.expires}).
        </div>
      ))}
      {error && <div className="settings-error">{error}</div>}
      {view.approvedAt === null ? (
        <label className="settings-check-row">
          <input type="checkbox" checked={open} onChange={(e) => setOpen(e.target.checked)} />
          Set up a responder
        </label>
      ) : null}
      {open ? (
        <>
          <label className="settings-field">
            Model
            <input
              className="settings-history-search automation-command-input"
              list="responder-models"
              value={form.model}
              onChange={(e) => patch({ model: e.target.value })}
              spellCheck={false}
            />
            <datalist id="responder-models">
              <option value="claude-opus-5-6" />
              <option value="claude-sonnet-5-6" />
              <option value="claude-haiku-5-5" />
            </datalist>
          </label>
          <label className="settings-field">
            Mode
            <select value={form.mode} onChange={(e) => patch({ mode: e.target.value === 'act' ? 'act' : 'ask' })}>
              <option value="ask">Ask me before every action</option>
              <option value="act">Act within the limits, ask past them</option>
            </select>
          </label>
          <label className="settings-field">
            Model calls a day, at most
            <input
              className="settings-history-search automation-command-input"
              value={form.maxCallsPerDay}
              onChange={(e) => patch({ maxCallsPerDay: e.target.value })}
            />
          </label>

          <h4>Actions and lookups</h4>
          {form.tools.map((tool) => (
            <CloudResponderTool
              key={tool.uid}
              tool={tool}
              onChange={(next) => setForm((f) => (f ? { ...f, tools: f.tools.map((t) => (t.uid === next.uid ? next : t)) } : f))}
              onRemove={() => setForm((f) => (f ? { ...f, tools: f.tools.filter((t) => t.uid !== tool.uid) } : f))}
            />
          ))}
          <label className="settings-field">
            Add
            <select
              value=""
              onChange={(e) => {
                const kind = e.target.value as ToolKind;
                if (kind) setForm((f) => (f ? { ...f, tools: [...f.tools, newTool(kind)] } : f));
              }}
            >
              <option value="">An action or lookup…</option>
              {TOOL_KINDS.map(([kind, label]) => (
                <option key={kind} value={kind}>
                  {label}
                </option>
              ))}
            </select>
            <span className="settings-hint">The ready-made ones have not been run against a real account.</span>
          </label>

          <h4>Never act on</h4>
          <p className="settings-hint">
            Anything that must never be touched, such as yourself and services you depend on. Private addresses are
            never acted on anyway. One per line.
          </p>
          {list('Addresses and ranges', 'addresses', '203.0.113.7\n198.51.100.0/24')}
          {list('Account ids', 'accounts', 'account id')}
          {list('Key ids', 'protectedKeys', 'key id')}

          <h4>Keys</h4>
          <p className="settings-hint">
            Kept for the responder only: your cloud host holds them, and the machine a run happens in never gets them.
          </p>
          {keyNames(form).map((name) => {
            const key = form.keys[name] ?? blankKey;
            const saved = view.savedKeys.includes(name);
            return (
              <fieldset key={name} className="automation-responder-tool">
                <legend>{name === MODEL_KEY ? `${name} (the model)` : name}</legend>
                <label className="settings-field">
                  {name} value
                  <input
                    className="settings-history-search automation-command-input"
                    type="password"
                    autoComplete="off"
                    value={key.secret}
                    onChange={(e) => patchKey(name, { secret: e.target.value })}
                    placeholder={saved ? 'Saved. Leave blank to keep it.' : 'Paste the key'}
                  />
                </label>
                <label className="settings-field">
                  {name} expires on
                  <input
                    className="settings-history-search"
                    type="date"
                    value={key.expires}
                    onChange={(e) => patchKey(name, { expires: e.target.value })}
                  />
                </label>
                <label className="settings-field">
                  {name} id at the vendor (optional)
                  <input
                    className="settings-history-search automation-command-input"
                    value={key.vendorId}
                    onChange={(e) => patchKey(name, { vendorId: e.target.value })}
                    spellCheck={false}
                  />
                  <span className="settings-hint">
                    With it, this key is never acted on.{saved ? ' To set or change it, type the value again.' : ''}
                  </span>
                </label>
              </fieldset>
            );
          })}

          <div className="settings-actions">
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => void act(() => window.sideboard.approveCloudResponder(id, responderDraft(form)))}
            >
              {view.approvedAt ? 'Review and approve responder again' : 'Review and approve responder'}
            </button>
            {view.approvedAt ? (
              <button type="button" disabled={busy} onClick={() => void act(() => window.sideboard.stopCloudResponder(id))}>
                Turn off responder
              </button>
            ) : null}
          </div>
          {view.approvedAt ? (
            <p className="settings-hint">
              Turning it off deletes its keys from this Mac and your cloud, so it can no longer undo what it did. You are
              asked first, with what is still in force.
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
