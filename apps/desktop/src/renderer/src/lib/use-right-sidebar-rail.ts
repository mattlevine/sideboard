import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { Thread } from '@sideboard-ai/core';
import type { RightSidebarFocus } from '../components/RightSidebar';
import type { WorkspaceSetupState } from '../components/RightSidebarSummary';
import { writeRightSidebarOpen } from './right-sidebar-prefs';

function norm(path: string | null | undefined): string {
  return (path ?? '').trim().replace(/\/+$/, '');
}

/**
 * The workspace sidebar starts open; closing it is remembered per workspace. While it is
 * closed, the chat header shows its state as chips (`RightSidebarSummary`), and a chip
 * opens it on that tab. It also opens by itself — for this view only, not saved — when setup
 * fails or the pull request's checks turn red. It never closes by itself.
 */
export function useRightSidebarRail({
  selected,
  threadsRef,
  worktreeKey,
  visible,
  artifactColumnOpen,
  setRightPeek,
  setRightSidebarOpen,
}: {
  selected: Thread | null | undefined;
  threadsRef: MutableRefObject<Thread[]>;
  worktreeKey: string | null;
  visible: boolean;
  artifactColumnOpen: boolean;
  setRightPeek: Dispatch<SetStateAction<boolean>>;
  setRightSidebarOpen: Dispatch<SetStateAction<boolean>>;
}) {
  const [focus, setFocus] = useState<RightSidebarFocus | null>(null);
  const [setupByWorktree, setSetupByWorktree] = useState<Record<string, 'running' | 'failed'>>({});

  /** `persist` = the person asked (saved per worktree); otherwise this view only. */
  const reveal = useCallback(
    (persist: boolean) => {
      if (artifactColumnOpen) {
        setRightPeek(true);
        return;
      }
      setRightSidebarOpen(true);
      if (persist) writeRightSidebarOpen(worktreeKey, true);
    },
    [artifactColumnOpen, worktreeKey, setRightPeek, setRightSidebarOpen],
  );

  const toggle = useCallback(() => {
    if (artifactColumnOpen) {
      setRightPeek((v) => !v);
      return;
    }
    setRightSidebarOpen((v) => {
      writeRightSidebarOpen(worktreeKey, !v);
      return !v;
    });
  }, [artifactColumnOpen, worktreeKey, setRightPeek, setRightSidebarOpen]);

  const openTo = useCallback(
    (next: Omit<RightSidebarFocus, 'nonce'>) => {
      reveal(true);
      setFocus({ ...next, nonce: Date.now() });
    },
    [reveal],
  );

  // A request is for one opening; a later reopen starts on the remembered tabs.
  useEffect(() => {
    if (!visible) setFocus(null);
  }, [visible]);

  const revealRef = useRef(reveal);
  revealRef.current = reveal;
  const worktreeKeyRef = useRef(worktreeKey);
  worktreeKeyRef.current = worktreeKey;

  useEffect(() => {
    return window.sideboard.onEvent((event) => {
      if (event.type !== 'setup_started' && event.type !== 'setup_finished') return;
      const key = norm(threadsRef.current.find((t) => t.id === event.threadId)?.worktreePath);
      if (!key) return;
      const failed = event.type === 'setup_finished' && event.exitCode != null && event.exitCode !== 0;
      setSetupByWorktree((prev) => {
        const next = { ...prev };
        if (event.type === 'setup_started') next[key] = 'running';
        else if (failed) next[key] = 'failed';
        else delete next[key];
        return next;
      });
      if (failed && key === norm(worktreeKeyRef.current)) {
        revealRef.current(false);
        setFocus({ lower: 'setup', nonce: Date.now() });
      }
    });
  }, [threadsRef]);

  const checksRef = useRef<{ id: string | null; failed: boolean }>({ id: null, failed: false });
  const selectedId = selected?.id ?? null;
  const checksFailed = Boolean(selected?.prChecksFailed);
  useEffect(() => {
    const prev = checksRef.current;
    checksRef.current = { id: selectedId, failed: checksFailed };
    if (selectedId && prev.id === selectedId && !prev.failed && checksFailed) {
      revealRef.current(false);
      setFocus({ upper: 'checks', nonce: Date.now() });
    }
  }, [selectedId, checksFailed]);

  const setupState: WorkspaceSetupState = setupByWorktree[norm(worktreeKey)] ?? null;
  return { focus, setupState, reveal, toggle, openTo };
}
