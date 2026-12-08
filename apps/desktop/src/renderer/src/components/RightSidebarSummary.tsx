import type { Thread } from '@sideboard-ai/core';
import { useWorktreeDirtyStat } from '../lib/worktree-diff-stat';
import type { RightSidebarFocus } from './RightSidebar';
import { WorktreeCardPrButton } from './WorktreeCardParts';

export type WorkspaceSetupState = 'running' | 'failed' | null;

/**
 * The workspace state the right sidebar would show, as chips in the chat header
 * while that sidebar is closed: setup, a running script, uncommitted changes,
 * failing checks, and the pull request. Each chip opens the sidebar on its tab.
 * Nothing to report → nothing drawn.
 */
export function RightSidebarSummary({
  thread,
  setupState,
  onOpen,
  onOpenPr,
}: {
  thread: Thread;
  setupState: WorkspaceSetupState;
  onOpen: (focus: Omit<RightSidebarFocus, 'nonce'>) => void;
  onOpenPr: () => void;
}) {
  const { stat, loaded } = useWorktreeDirtyStat(
    thread.id,
    thread.worktreePath,
    thread.status,
    thread.repoPath,
  );
  const additions = stat?.additions ?? 0;
  const deletions = stat?.deletions ?? 0;
  const hasChanges = loaded && (additions > 0 || deletions > 0 || Boolean(stat?.dirty));
  const runs = thread.activeRuns ?? [];
  const running = runs.length > 0 || Boolean(thread.devPort);
  const port = thread.devPort || runs[0]?.port || 0;
  const runLabel = port > 0 ? `:${port}` : (runs[0]?.scriptName ?? 'Running');
  const showPr = Boolean(thread.prUrl) || (hasChanges && !thread.cowboy);

  return (
    <div className="right-summary" role="group" aria-label="Workspace status">
      {setupState ? (
        <button
          type="button"
          className={`right-summary-chip${setupState === 'failed' ? ' is-err' : ''}`}
          title={setupState === 'failed' ? 'Setup failed — open Setup' : 'Setup is running — open Setup'}
          onClick={() => onOpen({ lower: 'setup' })}
        >
          <span className={`right-summary-dot ${setupState === 'failed' ? 'is-err' : 'is-live'}`} aria-hidden />
          {setupState === 'failed' ? 'Setup failed' : 'Setup'}
        </button>
      ) : null}
      {running ? (
        <button
          type="button"
          className="right-summary-chip"
          title={`${runs.length > 1 ? `${runs.length} scripts running` : 'Running'} — open Run`}
          onClick={() => onOpen({ lower: 'run' })}
        >
          <span className="right-summary-dot is-ok" aria-hidden />
          {runLabel}
        </button>
      ) : null}
      {hasChanges ? (
        <button
          type="button"
          className="right-summary-chip"
          title="Uncommitted changes — open Changes"
          onClick={() => onOpen({ upper: 'changes' })}
        >
          {additions > 0 || deletions > 0 ? (
            <>
              <span className="right-summary-add">+{additions}</span>
              <span className="right-summary-del">−{deletions}</span>
            </>
          ) : (
            'Changes'
          )}
        </button>
      ) : null}
      {thread.prChecksFailed ? (
        <button
          type="button"
          className="right-summary-chip is-err"
          title="Checks failing — open Checks"
          onClick={() => onOpen({ upper: 'checks' })}
        >
          <span className="right-summary-dot is-err" aria-hidden />
          Checks
        </button>
      ) : null}
      {showPr ? (
        <WorktreeCardPrButton
          thread={thread}
          open
          compact
          onOpenPr={onOpenPr}
          onPrRequested={() => {}}
        />
      ) : null}
    </div>
  );
}
