import { useEffect, useRef, useState } from 'react';
import type { LeadAgentInfo, Thread } from '@sideboard-ai/core';

const BRIEF_PROMPT =
  'Brief me: what shipped, what is running, and what needs me. Act on what you can first; list only what is left for me.';

/**
 * The lead's home strip, shown above its chat: who it is, Brief me, and its
 * role and memory (the person sees and edits what the lead keeps about them,
 * with Undo), plus whether it answers its workers' questions (off by default).
 * Renders nothing for any other chat.
 */
export function LeadHome({ thread }: { thread: Thread }) {
  const [info, setInfo] = useState<LeadAgentInfo | null>(null);
  const [open, setOpen] = useState(false);
  const [role, setRole] = useState('');
  const [memory, setMemory] = useState('');
  const [error, setError] = useState<string | null>(null);
  // Fields the person is editing: a refresh after a lead turn must not replace them.
  const dirty = useRef({ role: false, memory: false });
  const turns = thread.messages.length;

  useEffect(() => {
    let live = true;
    void window.sideboard
      .getLeadAgent()
      .then((next) => {
        if (!live) return;
        setInfo(next);
        if (!dirty.current.role) setRole(next.role);
        if (!dirty.current.memory) setMemory(next.memory);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
    // Re-read after each turn: the lead may have changed its memory.
  }, [thread.id, turns]);

  if (!info || info.threadId !== thread.id) return null;

  const fail = (err: unknown) => setError(err instanceof Error ? err.message : String(err));

  async function saveRole() {
    if (!info || role.trim() === info.role) {
      dirty.current.role = false;
      return;
    }
    try {
      const stored = await window.sideboard.setLeadRole(role);
      dirty.current.role = false;
      setInfo({ ...info, role: stored });
      setRole(stored);
    } catch (err) {
      fail(err);
    }
  }

  async function saveMemory() {
    if (!info || memory.trim() === info.memory) {
      dirty.current.memory = false;
      return;
    }
    setError(null);
    try {
      const out = await window.sideboard.setLeadMemory(memory);
      if (!out.ok) {
        // Keep the draft (still dirty) so the person can shorten it.
        setError(out.error);
        return;
      }
      dirty.current.memory = false;
      setInfo({ ...info, memory: out.memory, memoryChars: out.chars, canUndoMemory: true });
      setMemory(out.memory);
    } catch (err) {
      fail(err);
    }
  }

  async function toggleAnswers() {
    if (!info) return;
    setError(null);
    try {
      const on = await window.sideboard.setLeadAnswersWorkerAsks(!info.answersWorkerAsks);
      setInfo({ ...info, answersWorkerAsks: on });
    } catch (err) {
      fail(err);
    }
  }

  async function undo() {
    setError(null);
    try {
      const next = await window.sideboard.undoLeadMemory();
      dirty.current.memory = false;
      setInfo(next);
      setMemory(next.memory);
    } catch (err) {
      fail(err);
    }
  }

  return (
    <>
      <div className="child-list is-compact lead-strip">
        <span className="thread-meta">Lead · acts for you</span>
        <button
          type="button"
          className="child-chip"
          disabled={thread.status === 'running' || thread.status === 'queued'}
          onClick={() => void window.sideboard.sendToThread(thread.id, BRIEF_PROMPT).catch(fail)}
        >
          Brief me
        </button>
        <button
          type="button"
          className={`child-chip${open ? ' active' : ''}`}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          Role &amp; memory
        </button>
      </div>
      {open ? (
        <div className="lead-drawer">
          <label className="settings-hint" htmlFor="lead-role">
            Role
          </label>
          <textarea
            id="lead-role"
            className="settings-history-search"
            rows={2}
            maxLength={info.maxRoleChars}
            placeholder="Engineering lead for my repos. Sort what comes in, hand it to workspaces, and tell me what needs me."
            value={role}
            onChange={(e) => {
              dirty.current.role = true;
              setRole(e.target.value);
            }}
            onBlur={() => void saveRole()}
          />
          <div className="lead-drawer-row">
            <label className="settings-hint" htmlFor="lead-memory">
              Memory · {memory.length}/{info.maxMemoryChars}
            </label>
            <button type="button" className="child-chip" disabled={!info.canUndoMemory} onClick={() => void undo()}>
              Undo
            </button>
          </div>
          <textarea
            id="lead-memory"
            className="settings-history-search"
            rows={5}
            placeholder="Empty. The lead adds what it learns about you here."
            value={memory}
            onChange={(e) => {
              dirty.current.memory = true;
              setMemory(e.target.value);
            }}
            onBlur={() => void saveMemory()}
          />
          <div className="lead-drawer-row">
            <div>
              <div id="lead-answers-label">Lead answers its workers' questions</div>
              <div className="settings-hint">
                Plain questions from workspaces under the Lead. Merge, post, image, and comment drafts and plans stay with you.
              </div>
            </div>
            <button
              type="button"
              className={`settings-switch${info.answersWorkerAsks ? ' on' : ''}`}
              role="switch"
              aria-checked={info.answersWorkerAsks}
              aria-labelledby="lead-answers-label"
              onClick={() => void toggleAnswers()}
            >
              <span className="settings-switch-knob" />
            </button>
          </div>
          {error ? <div className="settings-error">{error}</div> : null}
        </div>
      ) : null}
    </>
  );
}
