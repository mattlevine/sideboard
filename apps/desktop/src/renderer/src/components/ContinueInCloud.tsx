import { useCallback, useEffect, useRef, useState } from 'react';
import type { CloudPromptReview, CloudPromptView, InventoryAnswers } from '@sideboard-ai/core';
import { errorText } from '../lib/ipc-error';
import { ContinueReview } from './ContinueReview';
import { SiteLink } from './SiteLink';

/** Reads again when an automation or the cloud changes. */
function useCloudRefresh(load: () => Promise<void>): void {
  useEffect(() => {
    const refresh = () => void load().catch(() => undefined);
    refresh();
    const offs = [window.sideboard.onCloudChanged?.(refresh), window.sideboard.onSchedulesChanged?.(refresh)];
    return () => offs.forEach((off) => off?.());
  }, [load]);
}

/** The line each automation's row shows about its cloud runs, by id. */
export function useCloudPromptLines(): Record<string, string> {
  const [lines, setLines] = useState<Record<string, string>>({});
  useCloudRefresh(useCallback(async () => setLines((await window.sideboard.listCloudPromptLines?.()) ?? {}), []));
  return lines;
}

/**
 * The switch on a saved prompt automation
 * (docs/system/cloud-automations-mac.md). Turning it on first says that
 * preparing the list of what a run uses sends the job to Claude; nothing is
 * sent until the person goes on, and nothing to the cloud until they approve
 * the list. It shows only when the cloud host can run prompt automations.
 */
export function ContinueInCloud({ id, unsaved }: { id: string; unsaved: boolean }) {
  const [view, setView] = useState<CloudPromptView | null>(null);
  const [review, setReview] = useState<CloudPromptReview | null>(null);
  /** Told that preparing the list sends the job to Claude, and not yet gone on. */
  const [asking, setAsking] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Counts up when what is being worked out is no longer wanted. */
  const wanted = useRef(0);

  const load = useCallback(async () => setView((await window.sideboard.getCloudPrompt?.(id)) ?? null), [id]);
  useCloudRefresh(load);
  useEffect(() => () => void (wanted.current += 1), []);

  if (!view) return null;
  const on = view.state !== 'off' && view.state !== 'stopping';

  async function act(run: (current: () => boolean) => Promise<void>) {
    const mine = (wanted.current += 1);
    const current = () => wanted.current === mine;
    setWorking(true);
    setError(null);
    try {
      await run(current);
    } catch (err) {
      if (current()) setError(errorText(err));
    } finally {
      if (current()) setWorking(false);
    }
  }

  const open = (answers?: InventoryAnswers) =>
    act(async (current) => {
      setAsking(false);
      const next = await window.sideboard.reviewCloudPrompt(id, answers);
      if (current()) setReview(next);
    });

  const approve = (token: string) =>
    act(async (current) => {
      if (!(await window.sideboard.approveCloudPrompt(token))) return;
      if (current()) setReview(null);
      await load();
    });

  const stop = () =>
    act(async () => {
      await window.sideboard.stopCloudPrompt(id);
      await load();
    });

  const close = () => {
    wanted.current += 1;
    setAsking(false);
    setWorking(false);
    setError(null);
    setReview(null);
  };

  return (
    <section className="automation-cloud-runs automations-editor">
      <label className="settings-check-row">
        <input
          type="checkbox"
          checked={on}
          disabled={working || (!on && unsaved)}
          onChange={() => (on ? void stop() : setAsking(!asking))}
        />
        Continue in cloud when the Mac is closed
      </label>
      {view.status ? (
        <div className={view.state === 'ready' ? 'automation-run-ok' : view.state === 'not-ready' ? 'settings-error' : 'settings-hint'} role="status">
          {view.status}
        </div>
      ) : (
        <p className="settings-hint">
          You see what a run uses before anything is copied to your cloud. <SiteLink page="continueInCloud">What this does</SiteLink>
        </p>
      )}
      {!on && unsaved && <p className="settings-hint">Save your changes first.</p>}
      {view.changes.length > 0 && (
        <div className="automation-changes">
          <ul>
            {view.changes.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      )}
      {on && (view.state === 'changed' || view.state === 'not-ready') && (
        <div className="settings-actions">
          <button type="button" className="primary" disabled={working || unsaved || asking} onClick={() => setAsking(true)}>
            Review and approve again
          </button>
        </div>
      )}
      {asking && (
        <>
          <p className="settings-hint" role="status">
            Preparing the list sends this job’s prompt and files to Claude{view.claude ? ', as running it does' : ''}.
          </p>
          <div className="settings-actions">
            <button type="button" className="primary" disabled={working || unsaved} onClick={() => void open()}>
              Continue
            </button>
            <button type="button" onClick={close}>
              Cancel
            </button>
          </div>
        </>
      )}
      {working && !review && (
        <p className="settings-hint" role="status">
          Working out what a run uses. This can take a minute.
        </p>
      )}
      {error && !review && <div className="settings-error">{error}</div>}
      {review && (
        <ContinueReview
          review={review}
          working={working}
          error={error}
          onAnswers={(answers) => void open(answers)}
          onApprove={() => void approve(review.token)}
          onClose={close}
        />
      )}
    </section>
  );
}
