import { useState } from 'react';
import type { CloudNote } from '@sideboard-ai/core';

/**
 * A note a cloud agent left for this Mac, such as "run the game and check the
 * new level" (docs/system/self-hosted-cloud.md §25.9, C5). Shown in full:
 * **Run** hands these words to an agent here, and nothing starts before it.
 */
export function NeedsYouCloudNote({ workspaceId, note, onDone }: { workspaceId: string; note: CloudNote; onDone: () => void }) {
  const [busy, setBusy] = useState<'run' | 'dismiss' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const decide = (run: boolean) => {
    setBusy(run ? 'run' : 'dismiss');
    setProblem(null);
    void window.sideboard
      .decideCloudNote(workspaceId, note.noteId, run)
      .then((result) => setProblem(result.ok ? null : result.message))
      .catch(() => setProblem('That did not work. Try again.'))
      .finally(() => {
        setBusy(null);
        onDone();
      });
  };
  return (
    <div className="cloud-ask">
      <div className="settings-hint">
        For your Mac{note.branch ? ` · ${note.branch}` : ''} · {new Date(note.at).toLocaleString()}
      </div>
      <pre className="cloud-ask-detail">{note.text}</pre>
      {problem ? <div className="settings-hint">{problem}</div> : null}
      <div className="connector-request-actions">
        <button type="button" disabled={busy !== null} onClick={() => decide(false)}>
          Dismiss
        </button>
        <button type="button" className="primary" disabled={busy !== null} onClick={() => decide(true)}>
          {busy === 'run' ? 'Starting…' : 'Run'}
        </button>
      </div>
    </div>
  );
}
