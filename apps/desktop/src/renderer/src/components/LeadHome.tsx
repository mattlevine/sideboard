import { useEffect, useRef, useState } from 'react';
import type { LeadAgentInfo, LeadBriefingInfo, Thread } from '@sideboard-ai/core';

/**
 * The lead's home strip, shown above its chat: who it is, Brief me (now, or
 * every morning on the lead's own automation), and its role and memory (the
 * person sees and edits what the lead keeps about them, with Undo). Renders
 * nothing for any other chat.
 */
export function LeadHome({ thread }: { thread: Thread }) {
  const [info, setInfo] = useState<LeadAgentInfo | null>(null);
  const [briefing, setBriefing] = useState<LeadBriefingInfo | null>(null);
  const [briefTime, setBriefTime] = useState('');
  const [open, setOpen] = useState(false);
  const [role, setRole] = useState('');
  const [memory, setMemory] = useState('');
  const [error, setError] = useState<string | null>(null);
  // Fields the person is editing: a refresh after a lead turn must not replace them.
  const dirty = useRef({ role: false, memory: false, time: false });
  const turns = thread.messages.length;

  useEffect(() => {
    let live = true;
    void window.sideboard
      .getLeadAgent()
      .then((next) => {
        if (!live) return;
        setInfo(next);
        setBriefing(next.briefing);
        if (!dirty.current.time) setBriefTime(next.briefing.time);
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

  async function saveBriefing(enabled: boolean, time: string) {
    setError(null);
    try {
      const next = await window.sideboard.setLeadBriefing({ enabled, time });
      dirty.current.time = false;
      setBriefing(next);
      setBriefTime(next.time);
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
          onClick={() => {
            if (briefing) void window.sideboard.sendToThread(thread.id, briefing.prompt).catch(fail);
          }}
        >
          Brief me
        </button>
        {briefing ? (
          <span className="lead-briefing">
            <button
              type="button"
              className={`settings-switch is-small${briefing.enabled ? ' on' : ''}`}
              role="switch"
              aria-checked={briefing.enabled}
              aria-label="Brief me every morning"
              title="A daily automation on this chat. It also shows in Automations."
              onClick={() => void saveBriefing(!briefing.enabled, briefTime || briefing.time)}
            >
              <span className="settings-switch-knob" />
            </button>
            <span className="thread-meta">Every morning at</span>
            <input
              type="time"
              className="lead-briefing-time"
              aria-label="Briefing time"
              value={briefTime}
              onChange={(e) => {
                dirty.current.time = true;
                setBriefTime(e.target.value);
              }}
              onBlur={() => {
                // Off: the time waits for the switch. On: moving it moves the automation.
                if (briefing.enabled && briefTime && briefTime !== briefing.time) void saveBriefing(true, briefTime);
              }}
            />
          </span>
        ) : null}
        <button
          type="button"
          className={`child-chip${open ? ' active' : ''}`}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          Role &amp; memory
        </button>
      </div>
      {error && !open ? <div className="settings-error lead-strip-error">{error}</div> : null}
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
          {error ? <div className="settings-error">{error}</div> : null}
        </div>
      ) : null}
    </>
  );
}
