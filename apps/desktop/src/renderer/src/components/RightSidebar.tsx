import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  DiffFile,
  DiffResult,
  DiffScope,
  EvidencePair,
  PrCheckRun,
  RepoSetupInfo,
  Thread,
  ThreadAttachment,
} from '@sideboard-ai/core';
import { buildPathRefAttachment } from '@sideboard/code-ref';
import { setSideboardFileDrag } from '../lib/sideboard-file-drag';
import {
  AddReferenceButton,
  AddReferenceMenu,
  contextMenuTarget,
  type PathRefTarget,
} from './AddReferenceAction';
import { FileTree } from './FileTree';
import { PrChecksPanel } from './PrChecksPanel';
import { ProofPanel } from './ProofPanel';
import { StackMap } from './StackMap';
import { ChangesScopeMenu } from './ChangesScopeMenu';
import { AGENT_ADD_SETUP_PROMPT, AGENT_SETUP_PROMPT } from '../lib/agent-setup-prompt';
import { setupPanelActions } from '../lib/setup-panel-actions';
import { followThreadPrMeta } from '../lib/follow-thread-pr';
import { threadPrFacts, usePrViewer } from '../lib/pr-viewer';
import { chatHeaderCi, prPillLabel, prPillTone, summarizeChecks, hasMergeConflictChecks, hasBranchBehindChecks, classifyMergeIssue, checksTabShortLabel } from '../lib/pr-format';
import {
  primaryGitAction,
  primaryGitIcon,
  primaryGitLabel,
} from '../lib/primary-git-action';
import {
  resolveSidebarGitPrompt,
  type SidebarGitAction,
} from '@sideboard/agent-git-actions';
import {
  ensureReviewRequestFile,
} from '../lib/review-request';
import { fileChangeMap, GitChangeBadge } from './GitChangeBadge';
import { EmbeddedTerminal } from './EmbeddedTerminal';
import { FloatingMenu } from './FloatingMenu';
import { RunScriptActions } from './RunScriptActions';
import {
  readTerminalSplit,
  writeRightSidebarLower,
  writeTerminalSplit,
} from '../lib/right-sidebar-prefs';
import { eventOnWorktree, sameWorktreePath } from '../lib/worktree-events';
import { errorText } from '../lib/ipc-error';
import { RunOutputPanel, type RunClearRequest } from './RunOutputPanel';
import { SetupOutputStream } from './SetupOutputStream';

interface Props {
  thread: Thread;
  onRefresh: () => void;
  /** Archive this worktree/chat tab (parent tracks loading in the sidebar). */
  onArchiveThread?: (
    threadId: string,
    meta?: { title?: string; removesWorktree?: boolean },
  ) => void | Promise<void>;
  archiving?: boolean;
  onAskAboutFile: (path: string) => void;
  openFilePath?: string | null;
  /** Path selected in the dedicated Changes center tab. */
  changesPath?: string | null;
  onOpenFile?: (
    path: string,
    opts?: {
      view?: 'edit' | 'diff';
      scope?: DiffScope;
      commitSha?: string | null;
      base?: string | null;
    },
  ) => void;
  /** Chat path click: switch to Files and highlight this folder. */
  revealDirectory?: { path: string; nonce: number } | null;
  /** A header chip asked for a tab (Changes, Checks, Setup, Run). New `nonce` = new request. */
  focusRequest?: RightSidebarFocus | null;
  /** Select another chat tab in this worktree (e.g. after creating one for setup). */
  onSelectChat?: (id: string, created?: Thread) => void;
  /** Notify parent so file tabs can show the same git markers. */
  onFileChanges?: (changes: ReturnType<typeof fileChangeMap>) => void;
  /** Attach a file/folder reference from the listing to the composer. */
  onAddReference?: (attachment: ThreadAttachment) => void;
  /** Open the native PR page (GitHub API), not github.com in a webview. */
  onOpenPr?: () => void;
  /** Settings → Advanced master switch. Updates while Checks stays open. */
  wakeOnGithubEdgesAllowed?: boolean;
  /**
   * The hide-sidebar toggle, at the far right of this header: the same spot the show
   * toggle had in the chat header, so a second click closes instead of hitting Archive.
   */
  sidebarToggle?: ReactNode;
}

type UpperTab = 'changes' | 'files' | 'checks' | 'proof';

/** Identity of a Proof list: every capture path, in order. */
function evidenceKey(pairs: EvidencePair[]): string {
  return pairs.map((p) => `${p.before?.path ?? ''}|${p.after?.path ?? ''}`).join('\n');
}
type LowerTab = 'setup' | 'run' | 'terminal';

export interface RightSidebarFocus {
  upper?: UpperTab;
  lower?: LowerTab;
  nonce: number;
}

interface RunScriptInfo {
  name: string;
  command: string;
  default?: boolean;
  icon?: string;
}

function setupEmptyCopy(info: RepoSetupInfo): string {
  if (info.hasSetupScript) {
    return 'Setup script output will appear here after running setup.';
  }
  if (!info.hasSettingsToml) {
    return 'No .sideboard/settings.toml or .conductor/settings.toml in this worktree.';
  }
  return 'No setup script defined in settings.toml.';
}

function SetupPanelActions({
  info,
  setupRunning,
  agentSetupBusy,
  rerun,
  onRun,
  onCreateSettings,
}: {
  info: RepoSetupInfo;
  setupRunning: boolean;
  agentSetupBusy: boolean;
  rerun: boolean;
  onRun: () => void;
  onCreateSettings: () => void;
}) {
  const { run: showRun, createToml: showCreateToml, addSetup: showAgentForMissingSetup } =
    setupPanelActions(info);
  if (!showRun && !showCreateToml && !showAgentForMissingSetup) return null;
  return (
    <>
      {showRun ? (
        <button
          type="button"
          className="ghost-action"
          disabled={setupRunning}
          onClick={onRun}
        >
          {setupRunning ? 'Running…' : rerun ? '▶ Run setup again' : '▶ Run setup'}
        </button>
      ) : null}
      {(showCreateToml || showAgentForMissingSetup) ? (
        <button
          type="button"
          className="ghost-action"
          disabled={agentSetupBusy}
          onClick={onCreateSettings}
        >
          {agentSetupBusy ? 'Starting agent…' : '▶ Setup with agent'}
        </button>
      ) : null}
    </>
  );
}

/** Prefer explicit default, then `dev`, and never fall back to `all`. */
function pickDefaultRunScript(scripts: RunScriptInfo[]): RunScriptInfo | null {
  if (!scripts.length) return null;
  return (
    scripts.find((s) => s.default === true) ??
    scripts.find((s) => s.name === 'dev') ??
    scripts.find((s) => s.name !== 'all') ??
    scripts[0] ??
    null
  );
}

function prNumber(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = url.match(/\/pull\/(\d+)/);
  return m?.[1] ?? null;
}

function diffFilesEqual(a: DiffFile[], b: DiffFile[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.path !== y.path ||
      x.status !== y.status ||
      x.additions !== y.additions ||
      x.deletions !== y.deletions ||
      x.patch !== y.patch
    ) {
      return false;
    }
  }
  return true;
}

/**
 * `reloadDiff` fetches the same scope in 2-3 passes (bare list, then meta,
 * then untracked) so it can paint fast. Each pass returns a brand-new
 * `DiffResult` even when nothing actually changed — during an active agent
 * turn that reload fires repeatedly (see the `thread.updatedAt` effect
 * below), and replacing `files` wholesale each time gave every row a new
 * array identity, flashing the M/A badges and stat counts on every poll.
 * Reuse the previous `files` array when its content is unchanged so React
 * only re-renders rows that actually differ.
 */
function mergeDiffResult(prev: DiffResult | null, next: DiffResult): DiffResult {
  if (!prev) return next;
  return diffFilesEqual(prev.files, next.files) ? { ...next, files: prev.files } : next;
}

function isNotGitError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes('not a git repository') ||
    m.includes('not a git repo') ||
    m.includes('fatal: not a git')
  );
}

function isMissingWorktreeError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes('worktree not found') ||
    (m.includes('cwd') && m.includes('enoent')) ||
    m.includes('the "cwd" option is invalid')
  );
}

export function RightSidebar({
  thread,
  onRefresh,
  onArchiveThread,
  archiving = false,
  onAskAboutFile,
  openFilePath = null,
  changesPath = null,
  onOpenFile,
  revealDirectory = null,
  focusRequest = null,
  onSelectChat,
  onFileChanges,
  onAddReference,
  onOpenPr,
  wakeOnGithubEdgesAllowed = false,
  sidebarToggle,
}: Props) {
  const [upper, setUpper] = useState<UpperTab>(() => focusRequest?.upper ?? 'files');
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewMenuOpen, setReviewMenuOpen] = useState(false);
  const reviewBtnRef = useRef<HTMLButtonElement>(null);
  const [pathRefMenu, setPathRefMenu] = useState<{
    target: PathRefTarget;
    x: number;
    y: number;
  } | null>(null);
  // Opening the sidebar shows a terminal, unless a chip asked for a tab or a script is
  // running (Run). Setup that is still running switches to Setup once its log loads.
  const [lower, setLower] = useState<LowerTab>(
    () =>
      focusRequest?.lower ??
      (thread.devPort || (thread.activeRuns?.length ?? 0) > 0 ? 'run' : 'terminal'),
  );
  const [terminalOpened, setTerminalOpened] = useState(() => lower === 'terminal');
  const [terminalSplit, setTerminalSplit] = useState(() =>
    readTerminalSplit(thread.worktreePath),
  );
  const [runOpened, setRunOpened] = useState(
    () =>
      lower === 'run' ||
      Boolean(thread.devPort) ||
      (thread.activeRuns?.length ?? 0) > 0,
  );
  const [setupOpened, setSetupOpened] = useState(() => lower === 'setup');
  const [diff, setDiff] = useState<DiffResult | null>(null);
  /** True after the includeMeta pass — first paint reports unpushed: 0. */
  const [gitMetaReady, setGitMetaReady] = useState(false);
  const [diffScope, setDiffScope] = useState<DiffScope>('commits');
  const [commitSha, setCommitSha] = useState<string | null>(null);
  const [allFiles, setAllFiles] = useState<string[] | null>(null);
  const [evidence, setEvidence] = useState<EvidencePair[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [initGitBusy, setInitGitBusy] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [hasHook, setHasHook] = useState(false);
  const [setupInfo, setSetupInfo] = useState<RepoSetupInfo | null>(null);
  const [setupHasOutput, setSetupHasOutput] = useState(false);
  const [setupRunning, setSetupRunning] = useState(false);
  const [agentSetupBusy, setAgentSetupBusy] = useState(false);
  const [runScripts, setRunScripts] = useState<RunScriptInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [runClearRequest, setRunClearRequest] = useState<RunClearRequest | null>(null);
  const [prMenuOpen, setPrMenuOpen] = useState(false);
  const [runMenuOpen, setRunMenuOpen] = useState(false);
  const prMenuRef = useRef<HTMLDivElement>(null);
  const runMenuRef = useRef<HTMLDivElement>(null);
  const [prChecks, setPrChecks] = useState<PrCheckRun[] | null>(null);
  const [prChecksError, setPrChecksError] = useState<string | null>(null);
  const [prChecksLoading, setPrChecksLoading] = useState(false);
  const [wakeOn, setWakeOn] = useState(false);
  useEffect(() => {
    setWakeOn(thread.wakeOnGithubEdges === true);
  }, [thread.id, thread.wakeOnGithubEdges]);
  /** Live GitHub PR state for the action bar (OPEN / MERGED / CLOSED + review). */
  const [prMeta, setPrMeta] = useState<{
    number: number;
    url: string;
    state: string;
    isDraft: boolean;
    title: string;
    baseRefName: string;
    reviewDecision: string | null;
    isInMergeQueue: boolean;
    mergeable: string | null;
    mergeStateStatus: string | null;
  } | null>(null);

  /** Stable id for the worktree this sidebar instance is bound to. */
  const worktreeKey = thread.worktreePath.replace(/\/$/, '') || thread.id;
  const worktreeKeyRef = useRef(worktreeKey);
  worktreeKeyRef.current = worktreeKey;
  const connectedPrKey = `${thread.prUrl ?? ''}\0${thread.branchName}`;
  const connectedPrKeyRef = useRef(connectedPrKey);
  connectedPrKeyRef.current = connectedPrKey;

  useEffect(() => {
    setGitMetaReady(false);
    setRunOpened(Boolean(thread.devPort) || (thread.activeRuns?.length ?? 0) > 0);
    setSetupOpened(false);
    setSetupHasOutput(false);
    setSetupRunning(false);
    // SetupOutputStream only mounts once setupOpened — hydrate here so a
    // mid-flight setup restores running chrome / the Setup tab on bind.
    if (typeof window.sideboard.getSetupLog !== 'function') return;
    const forWorktree = worktreeKey;
    const forThread = thread.id;
    void window.sideboard.getSetupLog(forThread).then((snap) => {
      if (worktreeKeyRef.current !== forWorktree) return;
      if (snap.output) setSetupHasOutput(true);
      if (snap.running) {
        setSetupRunning(true);
        setLower('setup');
      }
    });
    // worktreeKey only: chat tabs share parked Setup / Run / shell. Resetting
    // on thread.id unmounts those panes and drops in-memory Run logs.
  }, [worktreeKey]);

  useEffect(() => {
    setTerminalSplit(readTerminalSplit(worktreeKey));
  }, [worktreeKey]);

  useEffect(() => {
    writeTerminalSplit(worktreeKey, terminalSplit);
  }, [worktreeKey, terminalSplit]);

  useEffect(() => {
    if (!revealDirectory) return;
    setUpper('files');
    setFilter('');
  }, [revealDirectory]);

  const runsLive = Boolean(thread.devPort) || (thread.activeRuns?.length ?? 0) > 0;
  // Open on every opening; the chevron folds it to a tab strip for this opening only.
  const [lowerCollapsed, setLowerCollapsed] = useState(false);
  useEffect(() => {
    if (runsLive || setupRunning) setLowerCollapsed(false);
  }, [runsLive, setupRunning]);
  const selectLower = useCallback((tab: LowerTab) => {
    setLower(tab);
    setLowerCollapsed(false);
  }, []);

  useEffect(() => {
    if (!focusRequest) return;
    if (focusRequest.upper) setUpper(focusRequest.upper);
    if (focusRequest.lower) selectLower(focusRequest.lower);
  }, [focusRequest, selectLower]);

  useEffect(() => {
    writeRightSidebarLower(worktreeKey, lower);
    if (lower === 'terminal') setTerminalOpened(true);
    if (lower === 'run') setRunOpened(true);
    if (lower === 'setup') setSetupOpened(true);
  }, [worktreeKey, lower]);

  useEffect(() => {
    if (thread.devPort || (thread.activeRuns?.length ?? 0) > 0) setRunOpened(true);
  }, [thread.devPort, thread.activeRuns?.length]);

  useEffect(() => {
    if (setupRunning || setupHasOutput) setSetupOpened(true);
  }, [setupRunning, setupHasOutput]);

  const isCurrentWorktree = useCallback(
    (path: string | null | undefined) =>
      Boolean(path && sameWorktreePath(path, worktreeKeyRef.current)),
    [],
  );

  const reloadRunScripts = useCallback(() => {
    if (typeof window.sideboard.listRunScripts !== 'function') {
      setRunScripts([]);
      return;
    }
    const forWorktree = worktreeKey;
    void window.sideboard
      .listRunScripts(thread.id)
      .then((scripts) => {
        if (worktreeKeyRef.current !== forWorktree) return;
        setRunScripts(scripts);
      })
      .catch(() => {
        if (worktreeKeyRef.current !== forWorktree) return;
        setRunScripts([]);
      });
  }, [thread.id, worktreeKey]);

  useEffect(() => {
    void window.sideboard
      .hasConductorHook(thread.worktreePath, thread.repoPath)
      .then(setHasHook);
    void window.sideboard
      .getRepoSetupInfo(thread.worktreePath, thread.repoPath)
      .then(setSetupInfo);
    reloadRunScripts();
  }, [thread.worktreePath, thread.repoPath, thread.updatedAt, thread.id, reloadRunScripts]);

  useEffect(() => {
    const off = window.sideboard.onEvent((event) => {
      if (event.type === 'setup_started') {
        void eventOnWorktree(event.threadId, thread.id, isCurrentWorktree).then((ok) => {
          if (!ok) return;
          setSetupHasOutput(true);
          setSetupRunning(true);
          setSetupOpened(true);
          setLower('setup');
        });
      }
      if (event.type === 'setup_finished') {
        void eventOnWorktree(event.threadId, thread.id, isCurrentWorktree).then((ok) => {
          if (!ok) return;
          setSetupRunning(false);
          void window.sideboard
            .getRepoSetupInfo(thread.worktreePath, thread.repoPath)
            .then(setSetupInfo);
          void window.sideboard
            .hasConductorHook(thread.worktreePath, thread.repoPath)
            .then(setHasHook);
          reloadRunScripts();
        });
      }
      if (event.type === 'dev_server_started' || event.type === 'dev_server_stopped') {
        void eventOnWorktree(event.threadId, thread.id, isCurrentWorktree).then((ok) => {
          if (!ok) return;
          onRefresh();
        });
      }
      if (event.type === 'turn_finished') {
        void (async () => {
          if (!(await eventOnWorktree(event.threadId, thread.id, isCurrentWorktree))) {
            return;
          }
          if (worktreeKeyRef.current !== worktreeKey) return;
          void window.sideboard
            .getRepoSetupInfo(thread.worktreePath, thread.repoPath)
            .then(setSetupInfo);
          void window.sideboard
            .hasConductorHook(thread.worktreePath, thread.repoPath)
            .then(setHasHook);
          reloadRunScripts();
        })();
      }
    });
    return off;
  }, [
    thread.id,
    thread.worktreePath,
    thread.repoPath,
    worktreeKey,
    onRefresh,
    reloadRunScripts,
    isCurrentWorktree,
  ]);

  useEffect(() => {
    if (!prMenuOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (!prMenuRef.current?.contains(e.target as Node)) setPrMenuOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [prMenuOpen]);

  useEffect(() => {
    if (!runMenuOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (!runMenuRef.current?.contains(e.target as Node)) setRunMenuOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [runMenuOpen]);

  useEffect(() => {
    setRunMenuOpen(false);
  }, [thread.id, lower]);

  const reloadDiff = useCallback(() => {
    let cancelled = false;
    const forWorktree = worktreeKey;
    const forThreadId = thread.id;
    const listOpts = {
      scope: diffScope,
      commitSha: diffScope === 'commits' ? commitSha : null,
      includePatches: false as const,
    };
    setDiffError(null);

    const apply = (d: DiffResult, fromMeta: boolean) => {
      if (cancelled || worktreeKeyRef.current !== forWorktree) return;
      if (fromMeta) setGitMetaReady(true);
      setDiff((prev) => {
        const merged = mergeDiffResult(prev, d);
        // List-only passes report unpushed: 0 — keep the last meta values.
        if (!fromMeta && prev) {
          return { ...merged, dirty: prev.dirty, unpushed: prev.unpushed };
        }
        return merged;
      });
      if (
        (diffScope === 'commits' && !commitSha) ||
        diffScope === 'uncommitted'
      ) {
        onFileChanges?.(fileChangeMap(d.files));
      }
      if (upper === 'changes' && !fromMeta) {
        setSelected((prev) =>
          prev && d.files.some((f) => f.path === prev) ? prev : (d.files[0]?.path ?? null),
        );
      }
    };

    const mergeUntracked = (d: DiffResult) => {
      if (cancelled || worktreeKeyRef.current !== forWorktree) return;
      setDiff((prev) => {
        if (!prev) return d;
        const map = new Map(prev.files.map((f) => [f.path, f]));
        let added = false;
        for (const f of d.files) {
          if (!map.has(f.path)) {
            map.set(f.path, f);
            added = true;
          }
        }
        if (!added) return prev;
        const files = [...map.values()].sort((a, b) => a.path.localeCompare(b.path));
        if (
          (diffScope === 'commits' && !commitSha) ||
          diffScope === 'uncommitted'
        ) {
          onFileChanges?.(fileChangeMap(files));
        }
        return {
          ...prev,
          files,
          // Keep dirty from the includeMeta pass (`isDirty`). This list is
          // commits-vs-trunk plus untracked — files.length is not local dirt.
          dirty: prev.dirty,
          stat:
            files.length === prev.files.length
              ? prev.stat
              : `${files.length} file${files.length === 1 ? '' : 's'} changed`,
        };
      });
    };

    void window.sideboard
      .getDiff(forThreadId, {
        ...listOpts,
        includeMeta: false,
        includeUntracked: false,
      })
      .then((d) => {
        apply(d, false);
        if (cancelled) return;
        return window.sideboard.getDiff(forThreadId, {
          ...listOpts,
          includeMeta: true,
          // Keep the UI responsive while Diff opens — untracked paths are
          // appended in a third cheap pass after meta badges land.
          includeUntracked: false,
        });
      })
      .then((d) => {
        if (d) apply(d, true);
        if (cancelled) return;
        return window.sideboard.getDiff(forThreadId, {
          ...listOpts,
          includeMeta: false,
          includeUntracked: true,
        });
      })
      .then((d) => {
        if (d) mergeUntracked(d);
      })
      .catch((err: unknown) => {
        if (cancelled || worktreeKeyRef.current !== forWorktree) return;
        setDiff(null);
        setGitMetaReady(false);
        setDiffError(err instanceof Error ? err.message : String(err));
        onFileChanges?.({});
      });
    return () => {
      cancelled = true;
    };
  }, [thread.id, worktreeKey, diffScope, commitSha, upper, onFileChanges]);

  const activityReloadReady = useRef(false);
  useEffect(() => {
    activityReloadReady.current = false;
    const cleanup = reloadDiff();
    const readyTimer = window.setTimeout(() => {
      activityReloadReady.current = true;
    }, 0);
    return () => {
      window.clearTimeout(readyTimer);
      cleanup();
    };
  }, [thread.id, thread.worktreePath, reloadDiff]);

  // Agent turns bump updatedAt constantly — don't re-run git on every token.
  const reloadDiffRef = useRef(reloadDiff);
  reloadDiffRef.current = reloadDiff;
  useEffect(() => {
    if (!activityReloadReady.current) return;
    let cancel: (() => void) | undefined;
    const timer = window.setTimeout(() => {
      cancel = reloadDiffRef.current();
    }, 400);
    return () => {
      window.clearTimeout(timer);
      cancel?.();
    };
  }, [thread.updatedAt, thread.status]);

  function onDiffScopeChange(scope: DiffScope, sha?: string | null) {
    setDiffScope(scope);
    setCommitSha(scope === 'commits' ? (sha ?? null) : null);
  }

  useEffect(() => {
    setCommitSha(null);
    setDiffScope('commits');
  }, [thread.id]);

  async function initializeGitRepo() {
    setInitGitBusy(true);
    try {
      await window.sideboard.initializeGit(thread.id);
      setDiffError(null);
      reloadDiff();
      onRefresh();
    } catch (err) {
      setDiffError(err instanceof Error ? err.message : String(err));
    } finally {
      setInitGitBusy(false);
    }
  }

  const changeByPath = useMemo(
    () => (diff ? fileChangeMap(diff.files) : {}),
    [diff],
  );

  useEffect(() => {
    if (upper !== 'files') return;
    let cancelled = false;
    setFilesError(null);
    void window.sideboard
      .listFiles(thread.id)
      .then((files) => {
        if (cancelled) return;
        setAllFiles(files);
      })
      .catch((err: unknown) => {
        if (!cancelled) setFilesError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
    // Agent turns bump updatedAt constantly — don't re-walk files on every token.
  }, [thread.id, upper]);

  // Before/after window captures (computer_use capture). Re-read after a turn moves, debounced
  // like the diff, so the Proof tab appears once the first capture lands. Same paths: no re-render.
  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void window.sideboard
        .listEvidence(thread.id)
        .catch(() => [])
        .then((pairs) => {
          if (cancelled) return;
          setEvidence((prev) => (evidenceKey(prev) === evidenceKey(pairs) ? prev : pairs));
        });
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [thread.id, thread.updatedAt, thread.status]);

  const loadPrChecks = useCallback(async () => {
    const forWorktree = worktreeKey;
    setPrChecksLoading(true);
    setPrChecksError(null);
    try {
      const checks = await window.sideboard.getPrChecks(thread.id);
      if (worktreeKeyRef.current !== forWorktree) return;
      setPrChecks(checks);
    } catch (err) {
      if (worktreeKeyRef.current !== forWorktree) return;
      setPrChecks(null);
      setPrChecksError(errorText(err));
    } finally {
      if (worktreeKeyRef.current === forWorktree) setPrChecksLoading(false);
    }
  }, [thread.id, worktreeKey]);

  const loadPrMeta = useCallback(async () => {
    const forPr = connectedPrKey;
    try {
      const meta = await window.sideboard.getPrMeta(thread.id);
      if (connectedPrKeyRef.current !== forPr) return;
      if (!meta) {
        // Keep the follow stub when a PR is already connected.
        if (!forPr.split('\0')[0]) setPrMeta(null);
        return;
      }
      setPrMeta({
        number: meta.number,
        url: meta.url,
        state: meta.state,
        isDraft: meta.isDraft,
        title: meta.title,
        baseRefName: meta.baseRefName,
        reviewDecision: meta.reviewDecision,
        isInMergeQueue: Boolean(meta.isInMergeQueue),
        mergeable: meta.mergeable ?? null,
        mergeStateStatus: meta.mergeStateStatus ?? null,
      });
    } catch {
      if (connectedPrKeyRef.current !== forPr) return;
      if (!forPr.split('\0')[0]) setPrMeta(null);
    }
  }, [thread.id, connectedPrKey]);

  useEffect(() => {
    setPrMeta((prev) => followThreadPrMeta(prev, thread));
  }, [
    thread.prUrl,
    thread.prState,
    thread.prIsDraft,
    thread.prTitle,
    thread.prReviewDecision,
    thread.prMergeable,
    thread.prMergeStateStatus,
    thread.prIsInMergeQueue,
  ]);

  useEffect(() => {
    void loadPrMeta();
    // Intentionally omit thread.updatedAt — agent turns must not re-hit GraphQL.
  }, [loadPrMeta, thread.prUrl, thread.branchName, thread.sourceRef, thread.sourceType]);

  // After a turn ends (this chat or a sibling in the same worktree), re-check
  // dirty/unpushed so Commit & push flips to Ready for review / Merge when clean.
  useEffect(() => {
    const off = window.sideboard.onEvent((event) => {
      if (event.type !== 'turn_finished' && event.type !== 'status_changed') return;
      if (
        event.type === 'status_changed' &&
        event.status !== 'idle' &&
        event.status !== 'stopped'
      ) {
        return;
      }

      void (async () => {
        if (event.threadId !== thread.id) {
          try {
            const other = await window.sideboard.getThread(event.threadId);
            if (!other || !isCurrentWorktree(other.worktreePath)) {
              return;
            }
          } catch {
            return;
          }
        }
        if (worktreeKeyRef.current !== worktreeKey) return;
        reloadDiff();
        if (upper === 'files') {
          void window.sideboard.listFiles(thread.id).then((files) => {
            if (worktreeKeyRef.current !== worktreeKey) return;
            setAllFiles(files);
          }).catch(() => undefined);
        }
        if (event.type === 'turn_finished') {
          void loadPrMeta().then(() => {
            // getPrMeta may persist a newly discovered prUrl — refresh thread props.
            onRefresh();
          });
          void loadPrChecks();
        }
      })();
    });
    return off;
  }, [
    thread.id,
    thread.worktreePath,
    worktreeKey,
    upper,
    reloadDiff,
    loadPrMeta,
    loadPrChecks,
    onRefresh,
    isCurrentWorktree,
  ]);

  const lastConnectedPrKey = useRef(connectedPrKey);
  useEffect(() => {
    if (lastConnectedPrKey.current !== connectedPrKey) {
      lastConnectedPrKey.current = connectedPrKey;
      setPrChecks(null);
    }
    void loadPrChecks();
  }, [thread.id, connectedPrKey, loadPrChecks]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'r') {
        // Dev start/stop — match Conductor ⌘R
        if (!hasHook && !thread.devPort && !(thread.activeRuns?.length)) return;
        e.preventDefault();
        const primary =
          runScripts.find((s) => s.default === true)?.name ??
          runScripts.find((s) => s.name === 'dev')?.name ??
          runScripts.find((s) => s.name !== 'all')?.name ??
          runScripts[0]?.name;
        const primaryIsRunning = primary
          ? (thread.activeRuns ?? []).some((r) => r.scriptName === primary)
          : thread.devPort != null;
        if (primaryIsRunning) {
          void window.sideboard
            .stopDevScript(thread.id, primary)
            .then(onRefresh);
        } else {
          setLower('run');
          void window.sideboard
            .runDevScript(thread.id, primary)
            .then(onRefresh)
            .catch(alert);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hasHook, thread.devPort, thread.activeRuns, thread.id, onRefresh, runScripts]);

  const changeCount = diff?.files.length ?? 0;

  function focusChangedFile(path: string) {
    setSelected(path);
    onOpenFile?.(path, {
      view: 'diff',
      scope: diffScope,
      commitSha: diffScope === 'commits' ? commitSha : null,
      base: diff?.mergeBase ?? diff?.base ?? null,
    });
  }

  const prViewer = usePrViewer();
  const prUrl = prMeta?.url ?? thread.prUrl ?? null;
  const num = prMeta?.number != null ? String(prMeta.number) : prNumber(prUrl);
  const prState = (prMeta?.state ?? thread.prState ?? '').toUpperCase();
  const prMerged = prState === 'MERGED';
  const prClosed = prState === 'CLOSED';
  const prOpen = Boolean(prUrl) && !prMerged && !prClosed;
  const prDraft = prOpen && Boolean(prMeta ? prMeta.isDraft : thread.prIsDraft);
  const prReviewDecision = prOpen && !prDraft ? (prMeta?.reviewDecision ?? null) : null;
  const inMergeQueue = prOpen && Boolean(prMeta?.isInMergeQueue);
  const mergeIssue = classifyMergeIssue({
    mergeable: prMeta?.mergeable,
    mergeStateStatus: prMeta?.mergeStateStatus,
    inMergeQueue,
  });
  const mergeConflicts =
    prOpen &&
    !inMergeQueue &&
    (hasMergeConflictChecks(prChecks) || mergeIssue === 'conflicts');
  const branchBehind =
    prOpen &&
    !inMergeQueue &&
    !mergeConflicts &&
    (hasBranchBehindChecks(prChecks) || mergeIssue === 'behind');
  // The sidebar row's label and words (docs/system/attention.md). One CI state drives the label and the git button.
  const synced = threadPrFacts(thread, prViewer);
  const ci = chatHeaderCi(prChecks, synced.ciFailing);
  const pillLabel = prUrl
    ? prPillLabel({ merged: prMerged, closed: prClosed, draft: prDraft, mergeConflicts, inMergeQueue, viewerRole: synced.viewerRole, inReview: synced.inReview,
        reviewDecision: prReviewDecision ?? (prMeta ? null : synced.reviewDecision), checksFailed: ci.checksFailed })
    : null;
  const pillModifier = prPillTone(pillLabel?.id);
  const pillStatus = pillLabel?.word ?? '';
  const shortPillStatus = pillModifier === 'merged' || pillModifier === 'closed';
  /** Local work that still needs to land before merge. */
  const hasLocalChanges =
    Boolean(diff?.dirty) || (diff?.unpushed ?? 0) > 0;
  /** Origin has every local commit and the working tree is clean. */
  const originInSync = gitMetaReady && !hasLocalChanges;
  const prBase =
    prMeta?.baseRefName?.trim().replace(/^refs\/heads\//, '') || '';

  // Light poll while checks are pending or the PR is in a merge queue.
  useEffect(() => {
    const list = prChecks ?? [];
    const pendingChecks = list.some((c) => c.bucket === 'pending');
    if (!pendingChecks && !inMergeQueue) return;
    const id = window.setInterval(() => {
      void loadPrMeta();
      if (pendingChecks) void loadPrChecks();
    }, 15_000);
    return () => window.clearInterval(id);
  }, [prChecks, inMergeQueue, loadPrChecks, loadPrMeta]);

  const gitAction = primaryGitAction({
    prMerged,
    prClosed,
    cowboy: Boolean(thread.cowboy),
    hasPr: Boolean(prUrl),
    prDraft,
    inMergeQueue,
    mergeConflicts,
    branchBehind,
    hasLocalChanges,
    originInSync,
    reviewDecision: prReviewDecision,
    checksFailed: ci.checksFailed,
    checksPending: ci.checksPending,
  });

  // A status-only git button (look at the checks or the PR) says the label's word, and the
  // pill does not repeat it: one label per PR (docs/system/attention.md).
  const gitShowsLabel =
    (gitAction === 'checks-failing' || gitAction === 'needs-approval' || gitAction === 'changes-requested') &&
    pillLabel != null;
  const gitText = gitShowsLabel && pillLabel ? pillLabel.word : primaryGitLabel(gitAction);
  const showPillStatus = Boolean(pillStatus) && pillStatus !== gitText;

  function openPrSurface() {
    if (onOpenPr) onOpenPr();
    else if (prUrl) void window.sideboard.openExternal(prUrl);
  }

  function onPrimaryGitClick() {
    if (gitAction === 'checks-failing' || gitAction === 'checks-pending') {
      setUpper('checks');
      return;
    }
    if (
      gitAction === 'live' ||
      gitAction === 'closed' ||
      gitAction === 'queued' ||
      gitAction === 'needs-approval' ||
      gitAction === 'changes-requested'
    ) {
      openPrSurface();
      return;
    }
    if (gitAction === 'resolve' || gitAction === 'update') {
      void askAgentGit('resolve-conflicts');
      return;
    }
    if (gitAction === 'ready-for-review') {
      void askAgentGit('ready-for-review');
      return;
    }
    if (gitAction === 'merge') {
      void askAgentGit('merge');
      return;
    }
    if (gitAction === 'commit-push' || gitAction === 'cowboy-commit-push' || gitAction === 'cowboy-push') {
      void askAgentGit('commit-push');
      return;
    }
    void askAgentGit('create-pr');
  }

  function archiveThisChat() {
    void window.sideboard
      .listWorktreeChats(thread.id)
      .then((chats) => {
        const removesWorktree = chats.length <= 1 && !thread.cowboy;
        const title =
          thread.title.trim() || thread.branchName.replace(/^thread\//, '');
        const run = onArchiveThread
          ? Promise.resolve(
              onArchiveThread(thread.id, { title, removesWorktree }),
            )
          : window.sideboard.archiveThread(thread.id).then(onRefresh);
        return run;
      })
      .catch((err: unknown) => {
        window.alert(err instanceof Error ? err.message : String(err));
      });
  }

  const checksForBadge = prChecks;
  const checksTabLabel = useMemo(() => {
    if (!checksForBadge || checksForBadge.length === 0) return 'Checks';
    const s = summarizeChecks(checksForBadge);
    return s.label ? `Checks ${s.label}` : 'Checks';
  }, [checksForBadge]);
  const checksTabShort = useMemo(
    () => checksTabShortLabel(checksForBadge),
    [checksForBadge],
  );

  function fixCheckWithAgent(check: PrCheckRun) {
    const kind = check.kind ?? 'ci';
    let prompt: string;
    if (kind === 'mergeability') {
      prompt = resolveSidebarGitPrompt('resolve-conflicts', {
        prBase,
        resolveMergeConflicts: setupInfo?.prompts?.resolveMergeConflicts,
      });
    } else if (kind === 'review') {
      prompt = 'Address review comments.';
    } else {
      prompt = `Fix CI: ${check.name}.`;
    }
    void sendGitPrompt(prompt);
  }

  /** Same path as Resolve: `askGit` queues the action prompt on the worktree agent. */
  async function askAgentGit(action: SidebarGitAction) {
    setPrMenuOpen(false);
    if (busy) return;
    const gitAction = action === 'create-pr' ? 'create-draft' : action;
    setBusy(true);
    try {
      await window.sideboard.askGit(thread.id, gitAction);
      onRefresh();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function sendGitPrompt(prompt: string) {
    setPrMenuOpen(false);
    if (busy) return;
    setBusy(true);
    try {
      await window.sideboard.sendToThread(thread.id, prompt);
      onRefresh();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function runSetupScript() {
    try {
      await window.sideboard.runSetup(thread.id);
      onRefresh();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Run a merge-readiness review (reuse the unused singleton agent, else a new tab).
   * Same path as MCP `request_review`.
   */
  async function startAgentReview() {
    if (reviewBusy) return;
    setReviewBusy(true);
    setReviewMenuOpen(false);
    try {
      const tab = await window.sideboard.requestReview(thread.id);
      onSelectChat?.(tab.id, tab);
      onRefresh();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : String(err));
    } finally {
      setReviewBusy(false);
    }
  }

  /** Opt-in: open the review skill, or write/open `.context/review.md`. */
  async function customizeReviewGuidelines() {
    setReviewMenuOpen(false);
    try {
      const guidelines = await ensureReviewRequestFile(thread.id);
      onOpenFile?.(guidelines.path, { view: 'edit' });
    } catch (err) {
      window.alert(err instanceof Error ? err.message : String(err));
    }
  }

  async function useAgentSetup() {
    if (agentSetupBusy) return;
    setAgentSetupBusy(true);
    try {
      const agentBusy = thread.status === 'running' || thread.status === 'queued';
      let targetId = thread.id;
      if (agentBusy) {
        // Don't interrupt the active turn — open a sibling chat in this worktree.
        const tab = await window.sideboard.createChatTab({
          fromThreadId: thread.id,
          title: 'Setup',
        });
        targetId = tab.id;
        onSelectChat?.(tab.id, tab);
      }
      await window.sideboard.sendToThread(
        targetId,
        setupInfo?.hasSettingsToml ? AGENT_ADD_SETUP_PROMPT : AGENT_SETUP_PROMPT,
      );
      onRefresh();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : String(err));
    } finally {
      setAgentSetupBusy(false);
    }
  }

  const defaultRunScript = pickDefaultRunScript(runScripts);
  const primaryScriptName =
    defaultRunScript?.name ??
    thread.activeRuns?.[0]?.scriptName ??
    null;
  const primaryRunning = primaryScriptName
    ? (thread.activeRuns ?? []).some((r) => r.scriptName === primaryScriptName)
    : thread.devPort != null;
  const primaryPort =
    (primaryScriptName
      ? thread.activeRuns?.find((r) => r.scriptName === primaryScriptName)?.port
      : null) ??
    thread.devPort ??
    thread.activeRuns?.[0]?.port ??
    null;
  async function toggleDev() {
    setLower('run');
    // Main button only starts/stops the default script — never every script.
    if (primaryRunning) {
      await window.sideboard.stopDevScript(
        thread.id,
        primaryScriptName ?? undefined,
      );
      onRefresh();
      return;
    }
    if (!defaultRunScript) {
      void openRunConfig();
      return;
    }
    try {
      setRunClearRequest({ scriptName: defaultRunScript.name, token: Date.now() });
      await window.sideboard.runDevScript(thread.id, defaultRunScript.name);
      onRefresh();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : String(err));
    }
  }

  async function toggleNamedScript(name: string) {
    setLower('run');
    if (typeof window.sideboard.runDevScript !== 'function') {
      window.alert('Restart Sideboard to pick up the latest Run script APIs.');
      return;
    }
    const active = (thread.activeRuns ?? []).some((r) => r.scriptName === name);
    try {
      if (active) {
        await window.sideboard.stopDevScript(thread.id, name);
      } else {
        setRunClearRequest({ scriptName: name, token: Date.now() });
        await window.sideboard.runDevScript(thread.id, name);
      }
      onRefresh();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : String(err));
    }
  }

  async function openRunConfig() {
    // Prefer worktree settings (agent may have edited them); open in Sideboard tabs.
    const candidates = [
      '.sideboard/settings.toml',
      '.conductor/settings.toml',
    ];
    for (const rel of candidates) {
      try {
        const file = await window.sideboard.readFile(thread.id, rel);
        if (!file.binary) {
          onOpenFile?.(rel);
          return;
        }
      } catch {
        // try next
      }
    }
    // No config yet — ask an agent to create one.
    void useAgentSetup();
  }

  return (
    <aside className="right-sidebar">
      <div className={`right-top${pillModifier ? ` ${pillModifier}` : ''}`}>
        <div className="right-top-row">
          {prUrl ? (
            <div className={`pr-link${pillModifier ? ` ${pillModifier}` : ''}`}>
              <div className="pr-pill">
                <button
                  type="button"
                  className="pr-pill-main"
                  onClick={() => {
                    if (onOpenPr) onOpenPr();
                    else void window.sideboard.openExternal(prUrl);
                  }}
                  title={
                    pillStatus
                      ? `Open ${num ? `#${num}` : 'PR'} · ${pillStatus}`
                      : `Open ${num ? `#${num}` : 'pull request'}`
                  }
                >
                  <span className="pr-pill-num">{num ? `#${num}` : 'PR'}</span>
                </button>
                {showPillStatus ? (
                  <button
                    type="button"
                    className={`pr-pill-status${shortPillStatus ? ' is-short' : ''}`}
                    onClick={() => {
                      if (onOpenPr) onOpenPr();
                      else void window.sideboard.openExternal(prUrl);
                    }}
                    title={
                      pillStatus
                        ? `Open ${num ? `#${num}` : 'PR'} · ${pillStatus}`
                        : undefined
                    }
                  >
                    {pillStatus}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="pr-pill-ext"
                  onClick={() => void window.sideboard.openExternal(prUrl)}
                  title="Open on GitHub"
                >
                  ↗
                </button>
              </div>
            </div>
          ) : null}
          <div className="right-actions">
            {gitAction !== 'live' ? (
            <div className="split-btn" ref={prMenuRef}>
              <button
                type="button"
                className={`${prClosed ? 'btn-closed' : 'btn-continue'} split-main`}
                disabled={busy}
                onClick={onPrimaryGitClick}
                title={
                  gitAction === 'live'
                    ? 'Pull request merged — open on GitHub'
                    : gitAction === 'closed'
                      ? 'Pull request closed — open on GitHub'
                      : gitAction === 'queued'
                        ? 'In GitHub merge queue — open on GitHub'
                        : gitAction === 'resolve'
                        ? prBase
                          ? `Ask the agent to merge origin/${prBase} and resolve conflicts`
                          : 'Ask the agent to merge the PR base and resolve conflicts'
                        : gitAction === 'update'
                          ? prBase
                            ? `Ask the agent to update this branch from origin/${prBase}`
                            : 'Ask the agent to update this branch from the PR base'
                        : gitAction === 'ready-for-review'
                          ? 'Ask the agent to mark this draft pull request ready for review'
                          : gitAction === 'checks-failing'
                          ? 'CI is failing — open Checks'
                          : gitAction === 'checks-pending'
                          ? 'CI still running — open Checks'
                          : gitAction === 'needs-approval'
                          ? `${pillLabel?.title ?? 'Waiting for review'} — open the pull request`
                          : gitAction === 'changes-requested'
                          ? 'A reviewer requested changes — open the pull request'
                          : gitAction === 'merge'
                          ? prBase && prBase !== 'main' && prBase !== 'master'
                            ? `Ask the agent to merge this pull request into ${prBase}`
                            : 'Ask the agent to merge this pull request'
                          : gitAction === 'commit-push' || gitAction === 'cowboy-commit-push' || gitAction === 'cowboy-push'
                            ? 'Ask the agent to commit and push'
                            : 'Ask the agent to create a pull request'
                }
              >
                <span className="btn-icon" aria-hidden>
                  {primaryGitIcon(gitAction)}
                </span>
                <span className="btn-text">{gitText}</span>
              </button>
              {!prMerged && !prClosed && (
                <>
                  <button
                    type="button"
                    className="btn-continue split-caret"
                    disabled={busy}
                    title="More PR options"
                    onClick={() => setPrMenuOpen((v) => !v)}
                  >
                    ▾
                  </button>
                  {prMenuOpen && (
                    <div className="tool-menu">
                      {prUrl ? (
                        <>
                          {prDraft && originInSync && gitAction !== 'ready-for-review' ? (
                            <button
                              type="button"
                              onClick={() => void askAgentGit('ready-for-review')}
                            >
                              <span className="tool-menu-icon">✓</span>
                              <span>Ready for review</span>
                            </button>
                          ) : null}
                          {inMergeQueue ? (
                            <button
                              type="button"
                              onClick={() => {
                                setPrMenuOpen(false);
                                void window.sideboard.openExternal(prUrl);
                              }}
                            >
                              <span className="tool-menu-icon">↗</span>
                              <span>Open on GitHub</span>
                            </button>
                          ) : gitAction === 'commit-push' ||
                            gitAction === 'cowboy-commit-push' ||
                            gitAction === 'cowboy-push' ? (
                            <button
                              type="button"
                              onClick={() => void askAgentGit('merge')}
                            >
                              <span className="tool-menu-icon">⤵</span>
                              <span>Merge</span>
                            </button>
                          ) : gitAction === 'merge' ? (
                            <button
                              type="button"
                              onClick={() => void askAgentGit('commit-push')}
                            >
                              <span className="tool-menu-icon">↑</span>
                              <span>Commit & push</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => void askAgentGit('merge')}
                            >
                              <span className="tool-menu-icon">⤵</span>
                              <span>Merge</span>
                            </button>
                          )}
                          {!thread.stackId ? (
                            <button
                              type="button"
                              onClick={() => {
                                setPrMenuOpen(false);
                                void (async () => {
                                  try {
                                    await window.sideboard.initStackFromThread(
                                      thread.id,
                                    );
                                    onRefresh();
                                  } catch (err) {
                                    window.alert(
                                      err instanceof Error
                                        ? err.message
                                        : String(err),
                                    );
                                  }
                                })();
                              }}
                            >
                              <span className="tool-menu-icon">☰</span>
                              <span>Init PR stack</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setPrMenuOpen(false);
                                void (async () => {
                                  try {
                                    await window.sideboard.openPrStackLayers(
                                      thread.id,
                                    );
                                    onRefresh();
                                  } catch (err) {
                                    window.alert(
                                      err instanceof Error
                                        ? err.message
                                        : String(err),
                                    );
                                  }
                                })();
                              }}
                            >
                              <span className="tool-menu-icon">☰</span>
                              <span>Open all stack layers</span>
                            </button>
                          )}
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => void askAgentGit('create-draft')}
                          >
                            <span className="tool-menu-icon">⎇</span>
                            <span>Create draft PR</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void askAgentGit('create-web')}
                          >
                            <span className="tool-menu-icon">↗</span>
                            <span>Create PR in browser</span>
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
            ) : null}
            {/* Archive is the next step only once the PR is merged or closed; until then it is an icon. */}
            <button
              type="button"
              className={`primary btn-archive${prMerged || prClosed ? ' is-next' : ''}`}
              title="Archive thread"
              aria-label="Archive"
              onClick={archiveThisChat}
            >
              <span className="btn-icon" aria-hidden>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="4" width="18" height="4" rx="1" />
                  <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4" />
                </svg>
              </span>
              <span className="btn-text">Archive</span>
            </button>
            {sidebarToggle}
          </div>
        </div>
        <StackMap
          thread={thread}
          onRefresh={onRefresh}
          onSelectChat={onSelectChat}
        />
      </div>

      <div className="right-upper">
        <div className="right-tabs">
          <div className="right-tabs-scroll">
            <button
              type="button"
              className={upper === 'files' ? 'active' : ''}
              onClick={() => setUpper('files')}
              title="All files"
            >
              <span className="tab-full">All files</span>
              <span className="tab-short">Files</span>
            </button>
            <button
              type="button"
              className={upper === 'changes' ? 'right-tab-elastic active' : 'right-tab-elastic'}
              onClick={() => setUpper('changes')}
              title={changeCount ? `Changes (${changeCount})` : 'Changes'}
            >
              <span className="tab-full">Changes{changeCount ? ` ${changeCount}` : ''}</span>
              <span className="tab-short">Changes{changeCount ? ` ${changeCount}` : ''}</span>
            </button>
            <button
              type="button"
              className={upper === 'checks' ? 'right-tab-elastic active' : 'right-tab-elastic'}
              onClick={() => setUpper('checks')}
              title={checksTabLabel}
            >
              <span className="tab-full">{checksTabLabel}</span>
              <span className="tab-short">{checksTabShort}</span>
            </button>
            {evidence.length > 0 || thread.completionCheck || upper === 'proof' ? (
              <button
                type="button"
                className={upper === 'proof' ? 'active' : ''}
                onClick={() => setUpper('proof')}
                title="The completion check, and before and after captures of the window under test"
              >
                <span className="tab-full">Proof{evidence.length ? ` ${evidence.length}` : ''}</span>
                <span className="tab-short">Proof</span>
              </button>
            ) : null}
          </div>
          {changeCount ? (
          <div className="right-tabs-review">
            <button
              ref={reviewBtnRef}
              type="button"
              className="right-tabs-review-btn"
              title="Ask the agent to review these changes"
              disabled={reviewBusy || !changeCount}
              onClick={() => void startAgentReview()}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                aria-hidden
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"
                />
                <circle cx="12" cy="12" r="2.75" />
              </svg>
              <span className="tab-full">{reviewBusy ? 'Reviewing…' : 'Review'}</span>
            </button>
            <button
              type="button"
              className="right-tabs-review-more"
              title="Review options"
              aria-label="Review options"
              aria-haspopup="menu"
              aria-expanded={reviewMenuOpen}
              disabled={reviewBusy}
              onClick={() => setReviewMenuOpen((v) => !v)}
            >
              ▾
            </button>
            <FloatingMenu
              open={reviewMenuOpen}
              onClose={() => setReviewMenuOpen(false)}
              anchorRef={reviewBtnRef}
              align="right"
              minWidth={220}
            >
              <button
                type="button"
                disabled={!changeCount}
                onClick={() => void startAgentReview()}
              >
                Review changes
              </button>
              <button type="button" onClick={() => void customizeReviewGuidelines()}>
                Customize guidelines…
              </button>
            </FloatingMenu>
          </div>
          ) : null}
        </div>

        <div className="right-upper-body">
          {upper === 'changes' && (
            <>
              {!diffError || (!isNotGitError(diffError) && !isMissingWorktreeError(diffError)) ? (
                <div className="changes-scope-bar">
                  <ChangesScopeMenu
                    scope={diffScope}
                    commitSha={commitSha}
                    commits={diff?.commits}
                    scopeStats={diff?.scopeStats}
                    hasLastTurnBase={diff?.hasLastTurnBase ?? false}
                    onChange={onDiffScopeChange}
                  />
                </div>
              ) : null}
              {diffError && isNotGitError(diffError) && (
                <div className="empty changes-git-empty">
                  <p>Use a Git repository to track changes</p>
                  <button
                    type="button"
                    className="primary"
                    disabled={initGitBusy}
                    onClick={() => void initializeGitRepo()}
                  >
                    {initGitBusy ? 'Initializing…' : 'Initialize Repository'}
                  </button>
                </div>
              )}
              {diffError && isMissingWorktreeError(diffError) && (
                <div className="empty changes-git-empty">
                  <p>Worktree not found</p>
                  <span className="thread-meta">
                    This thread’s folder is missing, so changes can’t be tracked.
                  </span>
                </div>
              )}
              {diffError &&
                !isNotGitError(diffError) &&
                !isMissingWorktreeError(diffError) && (
                  <div className="empty">{diffError}</div>
                )}
              {!diffError && !diff && <div className="empty">Loading…</div>}
              {diff && diff.files.length === 0 && (
                <div className="empty">
                  {diff.scope === 'last_turn' && !diff.hasLastTurnBase
                    ? 'Run an agent turn to see its changes'
                    : diff.scope === 'staged'
                      ? 'No staged changes'
                      : diff.scope === 'unstaged'
                        ? 'No unstaged changes'
                      : diff.scope === 'uncommitted'
                        ? 'No uncommitted changes'
                        : diff.scope === 'commits' && diff.commitSha
                          ? 'No changes in this commit'
                          : `No changes vs ${diff.base}`}
                </div>
              )}
              {diff && diff.files.length > 0 && (
                <div className="right-file-list changes-file-list" data-skip-native-text-menu="">
                  {diff.files.map((f) => (
                    <div
                      key={f.path}
                      className="right-file-wrap"
                      onContextMenu={
                        onAddReference
                          ? (e) =>
                              setPathRefMenu(
                                contextMenuTarget(e, { path: f.path, kind: 'file' }),
                              )
                          : undefined
                      }
                    >
                      <button
                        type="button"
                        className={`right-file${f.path === selected || f.path === changesPath || f.path === openFilePath ? ' active' : ''}`}
                        onClick={() => focusChangedFile(f.path)}
                        draggable
                        onDragStart={(e) => {
                          setSideboardFileDrag(e.dataTransfer, [f.path], thread.id);
                        }}
                      >
                        <span className="right-file-path">{f.path}</span>
                        <GitChangeBadge
                          change={{
                            status: f.status,
                            additions: f.additions,
                            deletions: f.deletions,
                          }}
                        />
                      </button>
                      {onAddReference && (
                        <AddReferenceButton
                          label={f.path}
                          onAdd={() =>
                            onAddReference(
                              buildPathRefAttachment({ path: f.path, entry: 'file' }),
                            )
                          }
                        />
                      )}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {upper === 'files' && (
            <>
              <div className="right-file-filter">
                <input
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder="Filter files…"
                  title={thread.worktreePath}
                />
              </div>
              {filesError && <div className="empty">{filesError}</div>}
              {!filesError && !allFiles && <div className="empty">Loading files…</div>}
              {allFiles && allFiles.length === 0 && !revealDirectory && (
                <div className="empty">No tracked files</div>
              )}
              {allFiles && (allFiles.length > 0 || revealDirectory) && (
                <div className="right-file-list tall tree-scroll tree-fill">
                  <FileTree
                    paths={allFiles}
                    selected={openFilePath}
                    filter={filter}
                    focusDirectory={revealDirectory?.path ?? null}
                    focusNonce={revealDirectory?.nonce}
                    onSelect={(path) => onOpenFile?.(path)}
                    changes={changeByPath}
                    threadId={thread.id}
                    onAddReference={
                      onAddReference
                        ? (target) =>
                            onAddReference(
                              buildPathRefAttachment({
                                path: target.path,
                                entry: target.kind,
                                childPaths: target.childPaths,
                              }),
                            )
                        : undefined
                    }
                  />
                </div>
              )}
            </>
          )}

          {upper === 'checks' && (
            <>
              {wakeOnGithubEdgesAllowed && thread.sourceType !== 'orchestration' && (
                <div className="pr-wake-row">
                  <span>Wake on CI / review</span>
                  <button
                    type="button"
                    className={`settings-switch${wakeOn ? ' on' : ''}`}
                    role="switch"
                    aria-checked={wakeOn}
                    aria-label="Wake orchestrator on CI and review requests for this workspace"
                    onClick={() => {
                      const next = !wakeOn;
                      setWakeOn(next);
                      void window.sideboard
                        .setWakeOnGithubEdges(thread.id, next)
                        .then(() => onRefresh())
                        .catch(() => setWakeOn(!next));
                    }}
                  >
                    <span className="settings-switch-knob" />
                  </button>
                </div>
              )}
              <PrChecksPanel
                checks={prChecks}
                error={prChecksError}
                prUrl={prUrl}
                loading={prChecksLoading}
                onRefresh={() => void loadPrChecks()}
                onFixWithAgent={(check) => void fixCheckWithAgent(check)}
              />
            </>
          )}

          {upper === 'proof' && (
            <ProofPanel pairs={evidence} threadId={thread.id} check={thread.completionCheck} />
          )}

          {pathRefMenu && onAddReference && (
            <AddReferenceMenu
              target={pathRefMenu.target}
              x={pathRefMenu.x}
              y={pathRefMenu.y}
              onAdd={(target) =>
                onAddReference(
                  buildPathRefAttachment({
                    path: target.path,
                    entry: target.kind,
                  }),
                )
              }
              onClose={() => setPathRefMenu(null)}
            />
          )}

        </div>
      </div>

      <div className={`right-lower${lowerCollapsed ? ' is-collapsed' : ''}`}>
        <div className="right-tabs lower-tabs">
          <div className="lower-tabs-scroll">
            <button
              type="button"
              className={`${lower === 'setup' && !lowerCollapsed ? 'active' : ''}${setupRunning ? ' is-live' : ''}`}
              onClick={() => selectLower('setup')}
            >
              Setup
            </button>
            <button
              type="button"
              className={`${lower === 'run' && !lowerCollapsed ? 'active' : ''}${
                (thread.activeRuns?.length ?? 0) > 0 ? ' is-live' : ''
              }`}
              onClick={() => selectLower('run')}
            >
              Run
            </button>
            <button
              type="button"
              className={lower === 'terminal' && !lowerCollapsed ? 'active' : ''}
              onClick={() => selectLower('terminal')}
            >
              Terminal
            </button>
          </div>
          <RunScriptActions
            menuRef={runMenuRef}
            lower={lower}
            terminalSplit={terminalSplit}
            onToggleTerminalSplit={() => setTerminalSplit((v) => !v)}
            primaryPort={primaryPort}
            primaryRunning={primaryRunning}
            primaryScriptName={primaryScriptName}
            hasHook={hasHook}
            runScripts={runScripts}
            defaultRunScript={defaultRunScript}
            activeRuns={thread.activeRuns ?? []}
            runMenuOpen={runMenuOpen}
            onReloadRunScripts={reloadRunScripts}
            onToggleRunMenu={() => setRunMenuOpen((open) => !open)}
            onCloseRunMenu={() => setRunMenuOpen(false)}
            onToggleDev={() => {
              void toggleDev();
            }}
            onToggleNamedScript={(name) => {
              void toggleNamedScript(name);
            }}
            onOpenRunConfig={() => {
              void openRunConfig();
            }}
          />
          {!lowerCollapsed && !runsLive && !setupRunning ? (
            <button
              type="button"
              className="icon-btn right-lower-collapse"
              title="Collapse to tabs"
              aria-label="Collapse Setup, Run, and Terminal"
              onClick={() => setLowerCollapsed(true)}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden>
                <path d="M4 6 L8 10 L12 6" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          ) : null}
        </div>

        <div className="right-lower-body">
          {setupOpened && (
            <div
              className={`setup-panel-host${lower === 'setup' ? '' : ' is-parked'}${
                setupHasOutput || setupRunning ? ' has-log' : ''
              }`}
              aria-hidden={lower !== 'setup'}
            >
              <div className={`setup-panel${setupHasOutput || setupRunning ? ' has-log' : ''}`}>
                {!setupInfo ? (
                  <div className="panel-empty">
                    <div className="panel-empty-title">Loading setup…</div>
                  </div>
                ) : (
                  <>
                    <SetupOutputStream
                      threadId={thread.id}
                      worktreeKey={worktreeKey}
                      isCurrentWorktree={isCurrentWorktree}
                      running={setupRunning}
                      onLiveStarted={() => {
                        setSetupHasOutput(true);
                        setSetupRunning(true);
                        setSetupOpened(true);
                        setLower('setup');
                      }}
                      onHasOutput={() => setSetupHasOutput(true)}
                    />
                    {lower === 'setup' &&
                      (setupHasOutput || setupRunning ? (
                        // While setup runs, the tab's live dot says so; a disabled "Running…" bar adds nothing.
                        setupRunning ? null : (
                        <div className="panel-footer-actions">
                          <SetupPanelActions
                            info={setupInfo}
                            setupRunning={setupRunning}
                            agentSetupBusy={agentSetupBusy}
                            rerun
                            onRun={() => void runSetupScript()}
                            onCreateSettings={() => void useAgentSetup()}
                          />
                        </div>
                        )
                      ) : (
                        <div className="panel-empty">
                          <div className="panel-empty-title">No setup script output</div>
                          <p className="panel-empty-copy">{setupEmptyCopy(setupInfo)}</p>
                          <SetupPanelActions
                            info={setupInfo}
                            setupRunning={setupRunning}
                            agentSetupBusy={agentSetupBusy}
                            rerun={false}
                            onRun={() => void runSetupScript()}
                            onCreateSettings={() => void useAgentSetup()}
                          />
                        </div>
                      ))}
                  </>
                )}
              </div>
            </div>
          )}

          {runOpened && (
            <div
              className={`run-panel-host${lower === 'run' ? '' : ' is-parked'}`}
              aria-hidden={lower !== 'run'}
            >
              <RunOutputPanel
                threadId={thread.id}
                worktreeKey={worktreeKey}
                isCurrentWorktree={isCurrentWorktree}
                running={Boolean(thread.devPort || (thread.activeRuns?.length ?? 0) > 0)}
                activeRuns={thread.activeRuns ?? []}
                primaryScriptName={primaryScriptName}
                defaultScriptName={defaultRunScript?.name ?? null}
                canStart={hasHook || runScripts.length > 0}
                onStart={() => void toggleDev()}
                onStop={(name) => void toggleNamedScript(name)}
                clearRequest={runClearRequest}
              />
            </div>
          )}

          {terminalOpened && (
            <div
              className={`terminal-panel${lower === 'terminal' ? '' : ' is-parked'}${terminalSplit ? ' split' : ''}`}
              aria-hidden={lower !== 'terminal'}
            >
              <div className="terminal-split-pane">
                <EmbeddedTerminal
                  key={`${worktreeKey}:0`}
                  threadId={thread.id}
                  worktreePath={thread.worktreePath}
                  mode="shell"
                  pane={0}
                  active={lower === 'terminal'}
                />
              </div>
              {terminalSplit ? (
                <div className="terminal-split-pane">
                  <EmbeddedTerminal
                    key={`${worktreeKey}:1`}
                    threadId={thread.id}
                    worktreePath={thread.worktreePath}
                    mode="shell"
                    pane={1}
                    active={lower === 'terminal'}
                  />
                </div>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}
