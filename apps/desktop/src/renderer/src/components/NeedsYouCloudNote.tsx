import { useEffect, useState } from 'react';
import type { CloudNote, NotePreview } from '@sideboard-ai/core';

type Action = 'run' | 'setup' | 'dismiss';

/**
 * A note a cloud agent left for this Mac (docs/system/self-hosted-cloud.md
 * §25.9, C5). **Run** starts one script from this Mac's own settings, so the
 * card shows that command, where it runs and at which commit before the tap.
 * The agent's reason is shown as its words; nothing is sent to any agent.
 */
export function NeedsYouCloudNote({ workspaceId, note, onDone }: { workspaceId: string; note: CloudNote; onDone: () => void }) {
  const [preview, setPreview] = useState<NotePreview | null>(null);
  const [round, setRound] = useState(0);
  const [busy, setBusy] = useState<Action | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    let gone = false;
    void window.sideboard
      .previewCloudNote(workspaceId, note.noteId)
      .then((p) => {
        if (!gone) setPreview(p);
      })
      .catch(() => {
        if (!gone) setMessage('Sideboard could not work out what this would run. Try again.');
      });
    return () => {
      gone = true;
    };
  }, [workspaceId, note.noteId, round]);
  const decide = (action: Action) => {
    setBusy(action);
    setMessage(null);
    void window.sideboard
      .decideCloudNote(workspaceId, note.noteId, action, preview?.seen)
      .then((result) => setMessage(result.message))
      .catch(() => setMessage('That did not work. Try again.'))
      .finally(() => {
        setBusy(null);
        setRound((n) => n + 1);
        onDone();
      });
  };
  return (
    <div className="cloud-ask">
      <NoteDetails note={note} preview={preview} />
      {message ? <div className="settings-hint">{message}</div> : null}
      <div className="connector-request-actions">
        <button type="button" disabled={busy !== null} onClick={() => decide('dismiss')}>
          Dismiss
        </button>
        {preview?.setup ? (
          <button type="button" disabled={busy !== null || preview.problem !== null} onClick={() => decide('setup')}>
            {busy === 'setup' ? 'Starting…' : 'Run setup'}
          </button>
        ) : null}
        <button type="button" className="primary" disabled={busy !== null || !preview?.command || preview.problem !== null} onClick={() => decide('run')}>
          {busy === 'run' ? 'Starting…' : 'Run'}
        </button>
      </div>
    </div>
  );
}

/** What the tap would do, in words. `preview` null while it is being worked out. */
export function NoteDetails({ note, preview }: { note: CloudNote; preview: NotePreview | null }) {
  return (
    <>
      <div className="settings-hint">
        Your cloud agent asks to run <code>{note.script}</code> · {new Date(note.at).toLocaleString()}
      </div>
      {note.text ? <pre className="cloud-ask-detail">{note.text}</pre> : null}
      {!preview ? (
        <div className="settings-hint">Checking the branch…</div>
      ) : (
        <>
          {preview.command ? <pre className="cloud-ask-detail">{preview.command}</pre> : <div className="settings-hint">This project’s settings on your Mac have no script of that name.</div>}
          <div className="settings-hint">
            In {preview.target.title} · {note.branch} at {preview.commit}. It runs the branch’s code on this Mac.
          </div>
          {preview.setup ? (
            <>
              <div className="settings-hint">Run setup runs this first, if you tap it:</div>
              <pre className="cloud-ask-detail">{preview.setup}</pre>
            </>
          ) : null}
          {preview.held.length ? (
            <div className="settings-hint">
              The branch also changes {preview.held.join(', ')}. Those are not brought into the checkout, and commits there leave the branch’s versions alone. If main changes one of them too, merging main there is refused while{' '}
              <code>git status</code> looks clean; an agent in that workspace is told how to finish it.
            </div>
          ) : null}
          {preview.lfs.length ? (
            <div className="settings-hint">
              Git LFS files here arrive as pointers, not their contents: {preview.lfs.slice(0, 5).join(', ')}
              {preview.lfs.length > 5 ? ` and ${preview.lfs.length - 5} more` : ''}. If the script needs them, run <code>git lfs pull</code> in that workspace.
            </div>
          ) : null}
          {preview.problem ? <div className="settings-hint">{preview.problem}</div> : null}
        </>
      )}
    </>
  );
}
