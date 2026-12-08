import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { Thread } from '@sideboard-ai/core';
import type { RightSidebarFocus } from '../components/RightSidebar';
import type { WorkspaceSetupState } from '../components/RightSidebarSummary';
import { closeBesideArtifactClearsPref, writeRightSidebarBesideArtifact, writeRightSidebarOpen } from './right-sidebar-prefs';

export type RevealIntent = 'auto' | 'link' | 'person';

function norm(path: string | null | undefined): string {
  return (path ?? '').trim().replace(/\/+$/, '');
}

/**
 * The workspace sidebar starts open; closing it is remembered per workspace. While it is
 * closed, the chat header shows its state as chips (`RightSidebarSummary`), and a chip
 * opens it on that tab. It also opens by itself — for this view only, not saved — when setup
 * fails or the pull request's checks turn red. It never closes by itself.
 *
 * While an artifact column is open the sidebar steps aside, unless the person has kept it
 * beside an artifact before (`besideArtifact`, app-wide). Bringing it back beside an artifact
 * turns that on; closing it there turns it off when that setting was what showed it. An
 * automatic reveal, a folder link, or the phone there is this view only.
 */
export function useRightSidebarRail({
  selected,
  threadsRef,
  worktreeKey,
  visible,
  artifactColumnOpen,
  setRightPeek,
  rightSidebarOpen,
  besideArtifact,
  setRightSidebarOpen,
  setBesideArtifact,
}: {
  selected: Thread | null | undefined;
  threadsRef: MutableRefObject<Thread[]>;
  worktreeKey: string | null;
  visible: boolean;
  artifactColumnOpen: boolean;
  setRightPeek: Dispatch<SetStateAction<boolean>>;
  rightSidebarOpen: boolean;
  besideArtifact: boolean;
  setRightSidebarOpen: Dispatch<SetStateAction<boolean>>;
  setBesideArtifact: Dispatch<SetStateAction<boolean>>;
}) {
  const [focus, setFocus] = useState<RightSidebarFocus | null>(null);
  const [setupByWorktree, setSetupByWorktree] = useState<Record<string, 'running' | 'failed'>>({});

  /**
   * - `auto`: setup failed / checks red — this view only, never saved.
   * - `link`: a folder link or the phone — saved per worktree, but beside an artifact this
   *   view only (it must not change the app-wide `besideArtifact` layout).
   * - `person`: the right toggle or a header chip — saved per worktree, and beside an
   *   artifact it turns `besideArtifact` on.
   */
  const reveal = useCallback(
    (intent: RevealIntent) => {
      if (artifactColumnOpen && intent !== 'person') {
        setRightPeek(true);
        return;
      }
      if (artifactColumnOpen) {
        setBesideArtifact(true);
        writeRightSidebarBesideArtifact(true);
      }
      setRightSidebarOpen(true);
      if (intent !== 'auto') writeRightSidebarOpen(worktreeKey, true);
    },
    [artifactColumnOpen, worktreeKey, setRightPeek, setRightSidebarOpen, setBesideArtifact],
  );

  const toggle = useCallback(() => {
    if (artifactColumnOpen) {
      if (visible) {
        // Step aside beside artifacts again; the per-workspace open state is untouched,
        // so closing the artifact brings the sidebar back.
        setRightPeek(false);
        if (closeBesideArtifactClearsPref({ open: rightSidebarOpen, besideArtifact })) {
          setBesideArtifact(false);
          writeRightSidebarBesideArtifact(false);
        }
      } else {
        reveal('person');
      }
      return;
    }
    setRightSidebarOpen((v) => {
      writeRightSidebarOpen(worktreeKey, !v);
      return !v;
    });
  }, [artifactColumnOpen, visible, rightSidebarOpen, besideArtifact, reveal, worktreeKey, setRightPeek, setRightSidebarOpen, setBesideArtifact]);

  const openTo = useCallback(
    (next: Omit<RightSidebarFocus, 'nonce'>) => {
      reveal('person');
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
        revealRef.current('auto');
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
      revealRef.current('auto');
      setFocus({ upper: 'checks', nonce: Date.now() });
    }
  }, [selectedId, checksFailed]);

  const setupState: WorkspaceSetupState = setupByWorktree[norm(worktreeKey)] ?? null;
  return { focus, setupState, reveal, toggle, openTo };
}
