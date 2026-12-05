import { useEffect, useRef, useState } from 'react';
import type { WorktreeDirtyStat } from '@sideboard-ai/core';
import { GLOBAL_WORKSPACE_ID } from './global-workspace';

export type { WorktreeDirtyStat };

/** Statuses that mean the agent is done writing — reload the dirty glyph. */
const RELOAD_ON_STATUS = new Set(['idle', 'error', 'stopped', 'broken']);
const BUSY_STATUS = new Set(['queued', 'running']);

/** Let `git worktree add` / fetch finish before the first porcelain. */
const CREATE_DEFER_MS = 1_500;

const CLEAN: WorktreeDirtyStat = { additions: 0, deletions: 0, dirty: false };

/** Last stat seen per worktree path (any reader). */
const lastStatByPath = new Map<string, WorktreeDirtyStat>();

/**
 * Global chats store `__global__` on `repoPath` and a synthetic cwd on
 * `worktreePath`. The sidebar glyph skips those so it does not poll
 * `getWorktreeDirtyStat` (that call rejects in the main process).
 */
export function shouldSkipWorktreeDirtyStat(
  worktreePath: string,
  repoPath?: string | null,
): boolean {
  return (
    !worktreePath ||
    worktreePath === GLOBAL_WORKSPACE_ID ||
    repoPath === GLOBAL_WORKSPACE_ID
  );
}

/**
 * Uncommitted dirty stat for a sidebar/board worktree row.
 * Uses the cheap glyph IPC — not full `getDiff` (merge-base + PR-vs-main
 * + untracked walk). The first fetch is deferred so a pair of review-PR
 * creates does not stampede the repo lock; when the row mounts while the
 * agent is already queued/running it paints once immediately (last count
 * on remount) and the periodic reload waits for the turn to end.
 *
 * The last stat per worktree path is kept for the session, so a second reader
 * of the same workspace (the chat hover card under a sidebar row) paints the
 * row's count at once instead of "…" through the deferred first fetch.
 */
export function useWorktreeDirtyStat(
  threadId: string,
  worktreePath: string,
  status: string,
  repoPath?: string | null,
): { stat: WorktreeDirtyStat | null; loaded: boolean } {
  const skip = shouldSkipWorktreeDirtyStat(worktreePath, repoPath);
  const [stat, setStatState] = useState<WorktreeDirtyStat | null>(
    skip ? CLEAN : (lastStatByPath.get(worktreePath) ?? null),
  );
  const [loaded, setLoaded] = useState(skip || lastStatByPath.has(worktreePath));
  const setStat = (next: WorktreeDirtyStat) => {
    if (worktreePath) lastStatByPath.set(worktreePath, next);
    setStatState(next);
  };
  const fetchGen = useRef(0);
  const prevStatus = useRef<string | null>(null);
  const statusRef = useRef(status);
  statusRef.current = status;

  useEffect(() => {
    prevStatus.current = null;
    if (shouldSkipWorktreeDirtyStat(worktreePath, repoPath)) {
      setStatState(CLEAN);
      setLoaded(true);
      return;
    }
    // A new path: never keep the previous workspace's count on screen.
    const cached = lastStatByPath.get(worktreePath) ?? null;
    setStatState(cached);
    setLoaded(cached != null);
    let cancelled = false;
    const load = async (opts?: { skipWhenBusy?: boolean }) => {
      if (opts?.skipWhenBusy && BUSY_STATUS.has(statusRef.current)) return;
      const gen = ++fetchGen.current;
      try {
        const next = await window.sideboard.getWorktreeDirtyStat(threadId);
        if (cancelled || gen !== fetchGen.current) return;
        setStat(next);
        setLoaded(true);
      } catch {
        if (cancelled || gen !== fetchGen.current) return;
        setStat(CLEAN);
        setLoaded(true);
      }
    };
    // First paint: one fetch after the create window, even mid-turn, so a
    // remounted row shows its count instead of "…" for the whole turn.
    const first = window.setTimeout(() => void load(), CREATE_DEFER_MS);
    // Periodic: skip while the agent is writing — the status effect below
    // reloads once the turn ends.
    const interval = window.setInterval(
      () => void load({ skipWhenBusy: true }),
      12_000,
    );
    return () => {
      cancelled = true;
      window.clearTimeout(first);
      window.clearInterval(interval);
    };
  }, [threadId, worktreePath, repoPath]);

  useEffect(() => {
    if (shouldSkipWorktreeDirtyStat(worktreePath, repoPath)) return;
    const prev = prevStatus.current;
    prevStatus.current = status;
    // First paint already loaded via the id/path effect — only refetch after
    // a turn actually ends (queued/running → idle/error/…).
    if (prev == null || prev === status || !RELOAD_ON_STATUS.has(status)) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      const gen = ++fetchGen.current;
      void window.sideboard
        .getWorktreeDirtyStat(threadId)
        .then((next) => {
          if (cancelled || gen !== fetchGen.current) return;
          setStat(next);
          setLoaded(true);
        })
        .catch(() => {
          if (cancelled || gen !== fetchGen.current) return;
          setStat(CLEAN);
          setLoaded(true);
        });
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [status, threadId, worktreePath, repoPath]);

  return { stat, loaded };
}
