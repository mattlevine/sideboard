import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import type {
  AgentDoneSound,
  DiffScope,
  FollowUpBehavior,
  OrchestratorEvent,
  OrchestratorRuntime,
  Thread,
  ThreadAttachment,
  Workspace,
} from '@sideboard-ai/core';
import type { BoardOwnershipFilter, WorktreeSortMode } from '@sideboard/home-board';
import { lookupSoccerTeam } from '@sideboard/teams';
import { LivePaintProvider } from './lib/live-paint-context';
import { createLivePaintStore } from './lib/live-paint-store';
import { usePendingFrameAsk } from './lib/frame-confirm';
import type { LivePaintOp } from './lib/live-paint';
import {
  applyThreadToLists,
  createThreadRefreshScheduler,
  isFresherFullThread,
  mergeFullThreadIntoLists,
  threadListsUnchanged,
  vanishedLiveThreadIds,
  withoutLiveThreads,
} from './lib/thread-refresh';
import { PR_SYNC_INTERVAL_MS, PrStateSync } from './lib/pr-state-sync';
import { useTicketBlockerSync } from './lib/ticket-blocker-sync';
import { projectReviewLabelsFromSettings } from './lib/project-review-labels';
import { PrViewerProvider } from './lib/pr-viewer';
import { isAgentDoneSound, playAgentDoneSound } from './lib/agent-done-sound';
import { applyChatTextScale, resolveChatTextScale } from './lib/chat-text-scale';
import { ShowCostProvider } from './lib/show-cost';
import { usePhoneOpenFile, usePhoneSelectArtifact } from './lib/phone-open-file';
import { useDeepLinkChat } from './lib/deep-link-chat';
import { useOpenAttention } from './lib/open-attention';
import { useReadAloudSession } from './lib/use-read-aloud-session';
import { FollowUpBehaviorProvider } from './lib/follow-up-behavior';
import { Sidebar } from './components/Sidebar';
import { ThreadPanel } from './components/ThreadPanel';
import { CreateModal } from './components/CreateModal';
import { CreateProcessingOverlay } from './components/CreateProcessingOverlay';
import { OrchestratorPanel } from './components/OrchestratorPanel';
import { ConnectedOrchestratorBar } from './components/ConnectedOrchestratorBar';
import { orgRosterChildren } from './lib/org-chart';
import { GlobalBoard } from './components/GlobalBoard';
import { AutomationsView } from './components/AutomationsView';
import { OrgChartView } from './components/OrgChartView';
import { RightSidebar } from './components/RightSidebar';
import { RightSidebarSummary } from './components/RightSidebarSummary';
import { useRightSidebarRail } from './lib/use-right-sidebar-rail';
import { ChatPreviewProvider } from './components/ChatPreview';
import { useChatHistoryNav } from './lib/use-chat-history-nav';
import { SidebarToggle } from './components/SidebarToggle';
import { SettingsModal, type SettingsNavId } from './components/SettingsModal';
import { PanelResizeHandle } from './components/PanelResizeHandle';
import { TeamToastStack, type TeamToastItem } from './components/TeamToast';
import { GLOBAL_WORKSPACE_ID, isGlobalThread } from './lib/global-workspace';
import { settingsProjectPaths } from './components/project-settings-scope';
import { settingsFocusProject } from './lib/settings-focus-project';
import { useScheduleThis } from './lib/use-schedule-this';
import { normalizePreviewUrl } from './lib/preview-url';
import { readSidebarPref, readSidebarWidth, writeSidebarWidth } from './lib/left-sidebar-prefs';
import { isRightSidebarShown, readRightSidebarBesideArtifact, readRightSidebarOpen, readRightSidebarWidth, writeRightSidebarWidth } from './lib/right-sidebar-prefs';
import {
  loadChatSeen,
  markChatSeen,
  markChatUnread,
  setReviewRequestedChatIds,
  subscribeChatSeen,
  unreadWorktreeKey,
} from './lib/unread-worktrees';
import { loadChatPaneLedgers } from './lib/right-pane-ledger';
import { useNeedsYouCount, useNeedsYouReviews } from './lib/needs-you-reviews';
import { reviewRequestedChatIds } from './lib/home-board';
import { setPrOwnerChats } from './lib/pr-owner-chats';
import { readWorktreeSort, writeWorktreeSort } from './lib/worktree-sort';
import { readWorktreeOwnership, writeWorktreeOwnership } from './lib/worktree-ownership';
import type { AppView } from './lib/app-view';
import { routeCreateRequest, type CreateRequestMode, type CreateState } from './lib/create-route';
import { onOpenSettingsRequest } from './lib/settings-link';
import {
  orderWorktreeChatsForKey,
  writeLastWorktreeChatId,
} from './lib/worktree-tabs';
import {
  shouldHoldCreateOverlay,
  threadHasVisibleFirstTurn,
  type CreatePaneProgress,
} from './lib/pane-progress';

const LEFT_SIDEBAR_DEFAULT = 280;
const RIGHT_SIDEBAR_DEFAULT = 340;
const LEFT_SIDEBAR_MIN = 180;
const LEFT_SIDEBAR_MAX = 480;
const RIGHT_SIDEBAR_MIN = 240;
const RIGHT_SIDEBAR_MAX = 560;
function sameWorktreePath(a: string, b: string): boolean { return a.replace(/\/$/, '') === b.replace(/\/$/, ''); }


/** Non-blocking status in the chat empty pane (create + archive teardown). */
type PaneProgress = CreatePaneProgress;

export function App() {
  const [repoPath, setRepoPath] = useState('');
  const [threads, setThreads] = useState<Thread[]>([]);
  const [archived, setArchived] = useState<Thread[]>([]);
  const threadsRef = useRef<Thread[]>([]);
  const archivedRef = useRef<Thread[]>([]);
  const archivedHydratedRef = useRef(false);
  const settingsOpenRef = useRef(false);
  // Do not copy state back onto these refs each render: an urgent
  // setSelectedId can re-render before startTransition commits and restore
  // the pre-refresh lists so a following refreshThread reapplies onto stale data.
  /** Full transcripts for the open chat (list IPC is preview-only). */
  const fullByIdRef = useRef(new Map<string, Thread>());
  const [selectedRev, setSelectedRev] = useState(0);
  const [view, setView] = useState<AppView>('board');
  const [worktreeSort, setWorktreeSort] = useState<WorktreeSortMode>(readWorktreeSort);
  const [worktreeOwnership, setWorktreeOwnership] =
    useState<BoardOwnershipFilter>(readWorktreeOwnership);
  const [githubLogin, setGithubLogin] = useState<string | null>(null);
  const [projectReviewLabels, setProjectReviewLabels] = useState<Record<string, string>>(
    {},
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const [unreadEpoch, setUnreadEpoch] = useState(0);
  const [multiSelected, setMultiSelected] = useState<Set<string>>(new Set());
  /** Threads currently tearing down via archive (sidebar shows progress on each). */
  const [archivingIds, setArchivingIds] = useState<Set<string>>(() => new Set());
  const archivingIdsRef = useRef<Set<string>>(new Set());
  /** Keep the archive overlay until every in-flight teardown finishes. */
  const archiveOverlayHeld = useRef(false);
  const [createState, setCreateState] = useState<CreateState | null>(null);
  /** Non-blocking create/archive status shown in the chat empty state. */
  const [paneProgress, setPaneProgress] = useState<PaneProgress | null>(null);
  const livePaintStoreRef = useRef(createLivePaintStore());
  const livePaintStore = livePaintStoreRef.current;
  const [runtime, setRuntime] = useState<OrchestratorRuntime | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [appUpdate, setAppUpdate] = useState<{
    phase: 'available' | 'ready';
    version: string;
  } | null>(null);
  const [teamToasts, setTeamToasts] = useState<TeamToastItem[]>([]);
  const [prefill, setPrefill] = useState<string | undefined>();
  const [findChatCmd, setFindChatCmd] = useState<{ nonce: number; query: string } | null>(null);
  const readAloud = useReadAloudSession();
  const [openFilePath, setOpenFilePath] = useState<string | null>(null);
  const [openFiles, setOpenFiles] = useState<string[]>([]);
  const [openFileView, setOpenFileView] = useState<'edit' | 'diff'>('edit');
  const [openFileReveal, setOpenFileReveal] = useState<{
    startLine?: number;
    endLine?: number;
  } | null>(null);
  const [openUrls, setOpenUrls] = useState<string[]>([]);
  const [openUrl, setOpenUrl] = useState<string | null>(null);
  /** Dedicated Changes center tab (not a per-file name tab). */
  const [changesOpen, setChangesOpen] = useState(false);
  /** Native PR page (GitHub API), not an embedded github.com tab. */
  const [prPageOpen, setPrPageOpen] = useState(false);
  /** When set, switching `selectedId` should open the PR page instead of closing it. */
  const openPrAfterSelect = useRef<string | null>(null);
  const [changesPath, setChangesPath] = useState<string | null>(null);
  const [changesDiffScope, setChangesDiffScope] = useState<DiffScope>('uncommitted');
  const [changesCommitSha, setChangesCommitSha] = useState<string | null>(null);
  const [changesDiffBase, setChangesDiffBase] = useState<string | null>(null);
  const [fileChanges, setFileChanges] = useState<
    Record<string, { status: string; additions?: number; deletions?: number }>
  >({});
  const onFileChanges = useCallback(
    (changes: Record<string, { status: string; additions?: number; deletions?: number }>) => {
      setFileChanges(changes);
    },
    [],
  );

  useEffect(() => {
    setFileChanges({});
    setChangesOpen(false);
    setChangesPath(null);
    setOpenFileReveal(null);
    if (openPrAfterSelect.current && openPrAfterSelect.current === selectedId) {
      openPrAfterSelect.current = null;
      setPrPageOpen(true);
      return;
    }
    openPrAfterSelect.current = null;
    setPrPageOpen(false);
  }, [selectedId]);

  function openFile(
    path: string,
    opts?: {
      view?: 'edit' | 'diff';
      scope?: DiffScope;
      commitSha?: string | null;
      base?: string | null;
      startLine?: number;
      endLine?: number;
    },
  ) {
    // The orchestrator panel has no Changes view (its folder is not a git repo).
    const changes = !(selected?.sourceType === 'orchestration' || (selected && isGlobalThread(selected)));
    if (opts?.view === 'diff' && changes) {
      setChangesOpen(true);
      setChangesPath(path);
      setChangesDiffScope(opts.scope ?? 'uncommitted');
      setChangesCommitSha(opts.commitSha ?? null);
      setChangesDiffBase(opts.base ?? null);
      setOpenFilePath(null);
      setOpenFileReveal(null);
      setOpenUrl(null);
      setPrPageOpen(false);
      setOpenFileView('diff');
      return;
    }
    setChangesOpen(false);
    setOpenUrl(null);
    setPrPageOpen(false);
    setOpenFiles((prev) => (prev.includes(path) ? prev : [...prev, path]));
    setOpenFilePath(path);
    setOpenFileView('edit');
    setOpenFileReveal(
      opts?.startLine != null
        ? { startLine: opts.startLine, endLine: opts.endLine }
        : null,
    );
  }

  function closeFile(path: string) {
    setOpenFiles((prev) => {
      const next = prev.filter((p) => p !== path);
      setOpenFilePath((active) => {
        if (active !== path) return active;
        // Drop citation reveal so the next remaining tab does not jump to it.
        setOpenFileReveal(null);
        return next[next.length - 1] ?? null;
      });
      return next;
    });
  }

  function openPreviewUrl(raw: string) {
    const url = normalizePreviewUrl(raw);
    if (!url) {
      // Chat markdown may still hand us a safe http(s)/mailto URL that the
      // in-app preview can't load — fall back to the system browser.
      if (/^https?:\/\//i.test(raw.trim()) || /^mailto:/i.test(raw.trim())) {
        void window.sideboard.openExternal(raw.trim());
      }
      return;
    }
    setChangesOpen(false);
    setOpenFilePath(null);
    setPrPageOpen(false);
    setOpenUrls((prev) => (prev.includes(url) ? prev : [...prev, url]));
    setOpenUrl(url);
  }

  function selectPreviewUrl(url: string) {
    setChangesOpen(false);
    setOpenFilePath(null);
    setPrPageOpen(false);
    setOpenUrl(url);
  }

  function closePreviewUrl(url: string) {
    setOpenUrls((prev) => {
      const next = prev.filter((u) => u !== url);
      setOpenUrl((active) => {
        if (active !== url) return active;
        return next[next.length - 1] ?? null;
      });
      return next;
    });
  }

  function navigatePreviewUrl(from: string, toRaw: string) {
    const to = normalizePreviewUrl(toRaw);
    if (!to) return;
    setOpenUrls((prev) => {
      const without = prev.filter((u) => u !== from);
      return without.includes(to) ? without : [...without, to];
    });
    setOpenUrl(to);
  }

  function closeChanges() {
    setChangesOpen(false);
    setChangesPath(null);
    setChangesDiffScope('uncommitted');
    setChangesCommitSha(null);
    setChangesDiffBase(null);
  }

  function selectChangesTab() {
    setChangesOpen(true);
    setOpenFilePath(null);
    setOpenUrl(null);
    setPrPageOpen(false);
  }

  function openPrPage() {
    setChangesOpen(false);
    setOpenFilePath(null);
    setOpenUrl(null);
    setPrPageOpen(true);
  }

  function openPrForThread(id: string) {
    if (id !== selectedId) {
      openPrAfterSelect.current = id;
    }
    onSelect(id, false);
    setChangesOpen(false);
    setOpenFilePath(null);
    setOpenUrl(null);
    setPrPageOpen(true);
  }

  function closePrPage() {
    setPrPageOpen(false);
  }
  const [settingsOpen, setSettingsOpen] = useState(false);
  settingsOpenRef.current = settingsOpen;
  const frameAsking = usePendingFrameAsk() !== null;
  const [settingsInitialNav, setSettingsInitialNav] = useState<SettingsNavId>('agents');
  const [settingsInitialProject, setSettingsInitialProject] = useState<string | null>(null);
  /** Every Settings entry point. A no-op while open: the modal reads its start page once. */
  const openSettings = useCallback((nav: SettingsNavId = 'agents', project: string | null = null) => {
    if (settingsOpenRef.current) return;
    setSettingsInitialNav(nav);
    setSettingsInitialProject(project);
    setSettingsOpen(true);
  }, []);
  useEffect(() => onOpenSettingsRequest((pane) => openSettings(pane)), [openSettings]);
  const settingsPaths = useMemo(() => settingsProjectPaths(threads.map((t) => t.repoPath)), [threads]);
  /** Settings → Advanced → Show cost (when available) (default off). */
  const [showCost, setShowCost] = useState(false);
  /** Settings → Agents → Follow-up behavior (default steer). */
  const [followUpBehavior, setFollowUpBehavior] = useState<FollowUpBehavior>('steer');
  /** Settings → Advanced → Agent done sound (default off; prefer goal when enabling). */
  const [agentDoneSound, setAgentDoneSound] = useState<AgentDoneSound>('none'); const [wakeOnGithubEdgesAllowed, setWakeOnGithubEdgesAllowed] = useState(false);
  const agentDoneSoundRef = useRef<AgentDoneSound>('none');
  agentDoneSoundRef.current = agentDoneSound;
  const [leftSidebarOpen, setLeftSidebarOpen] = useState(() =>
    readSidebarPref('sideboard.leftSidebar', true),
  );
  const [rightSidebarOpen, setRightSidebarOpen] = useState(() => readRightSidebarOpen(null));
  const [leftSidebarWidth, setLeftSidebarWidth] = useState(() =>
    readSidebarWidth(
      'sideboard.leftSidebarWidth',
      LEFT_SIDEBAR_DEFAULT,
      LEFT_SIDEBAR_MIN,
      LEFT_SIDEBAR_MAX,
    ),
  );
  const [rightSidebarWidth, setRightSidebarWidth] = useState(() =>
    readRightSidebarWidth(null, RIGHT_SIDEBAR_DEFAULT),
  );
  const [revealDirectory, setRevealDirectory] = useState<{
    path: string;
    nonce: number;
  } | null>(null);

  const persistLeftSidebarWidth = useCallback((width: number) => {
    writeSidebarWidth('sideboard.leftSidebarWidth', width);
  }, []);

  function toggleLeftSidebar() {
    setLeftSidebarOpen((v) => {
      const next = !v;
      try {
        localStorage.setItem('sideboard.leftSidebar', next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  }

  const refreshBusy = useRef(false);
  const refreshQueued = useRef(false);

  const rememberFull = useCallback((thread: Thread | null) => {
    if (!thread) return;
    const prev = fullByIdRef.current.get(thread.id);
    if (!isFresherFullThread(prev, thread)) return;
    fullByIdRef.current.set(thread.id, thread);
    if (
      thread.id === selectedIdRef.current &&
      (!prev ||
        prev.updatedAt !== thread.updatedAt ||
        prev.messages.length !== thread.messages.length ||
        prev.status !== thread.status)
    ) {
      startTransition(() => {
        setSelectedRev((n) => n + 1);
      });
    }
  }, []);

  const commitThreadLists = useCallback((next: { threads: Thread[]; archived: Thread[] }) => {
    const selectedId = selectedIdRef.current;
    const cached = selectedId ? fullByIdRef.current.get(selectedId) ?? null : null;
    const merged = mergeFullThreadIntoLists(next, cached ?? null);
    // Before the render that shows these chats: failing CI is one red chat per workspace.
    setPrOwnerChats(merged.threads);
    if (
      threadListsUnchanged(
        { threads: threadsRef.current, archived: archivedRef.current },
        merged,
      )
    ) {
      threadsRef.current = merged.threads;
      archivedRef.current = merged.archived;
      return false;
    }
    threadsRef.current = merged.threads;
    archivedRef.current = merged.archived;
    startTransition(() => {
      setThreads(merged.threads);
      setArchived(merged.archived);
    });
    return true;
  }, []);

  const refresh = useCallback(async () => {
    if (refreshBusy.current) {
      refreshQueued.current = true;
      return;
    }
    refreshBusy.current = true;
    try {
      do {
        refreshQueued.current = false;
        const selectedId = selectedIdRef.current;
        const includeArchived =
          settingsOpenRef.current || !archivedHydratedRef.current;
        const [all, rt, ws, selectedFull] = await Promise.all([
          window.sideboard.getThreads(includeArchived),
          window.sideboard.getRuntime(),
          window.sideboard.listWorkspaces().catch(() => [] as Workspace[]),
          selectedId
            ? window.sideboard.getThread(selectedId).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (selectedId && !selectedFull) {
          fullByIdRef.current.delete(selectedId);
        } else {
          rememberFull(selectedFull);
        }
        const live = all.filter((t) => t.status !== 'archived');
        let archivedThreads = includeArchived
          ? all.filter((t) => t.status === 'archived')
          : archivedRef.current;
        if (includeArchived) {
          archivedHydratedRef.current = true;
        } else {
          // Live-only pass: a thread restored elsewhere (MCP / CLI) is live
          // again — drop its stale History copy. A thread that left the live
          // list was archived (desktop, MCP, or auto-archive on merge) —
          // refetch just those, slim (no transcript), so `archived` stays
          // correct without slimming every History record.
          archivedThreads = withoutLiveThreads(archivedThreads, live);
          const vanished = vanishedLiveThreadIds(threadsRef.current, live);
          if (vanished.length > 0) {
            const fetched = await Promise.all(
              vanished.map((id) => window.sideboard.getThreadSlim(id).catch(() => null)),
            );
            let lists = { threads: live, archived: archivedThreads };
            fetched.forEach((t, i) => {
              lists = applyThreadToLists(lists, t, vanished[i]!);
            });
            archivedThreads = lists.archived;
          }
        }
        commitThreadLists({ threads: live, archived: archivedThreads });
        startTransition(() => {
          setRuntime(rt);
          setWorkspaces(Array.isArray(ws) ? ws : []);
        });
      } while (refreshQueued.current);
    } finally {
      refreshBusy.current = false;
    }
  }, [commitThreadLists, rememberFull]);

  const refreshThread = useCallback(async (id: string) => {
    const [thread, rt] = await Promise.all([
      window.sideboard.getThread(id).catch(() => null),
      window.sideboard.getRuntime().catch(() => null),
    ]);
    if (!thread) fullByIdRef.current.delete(id);
    rememberFull(thread);
    const next = applyThreadToLists(
      { threads: threadsRef.current, archived: archivedRef.current },
      thread,
      id,
    );
    commitThreadLists(next);
    if (rt) {
      startTransition(() => {
        setRuntime(rt);
      });
    }
  }, [commitThreadLists, rememberFull]);

  const refreshWorkspaces = useCallback(async () => {
    try {
      const ws = await window.sideboard.listWorkspaces();
      setWorkspaces(Array.isArray(ws) ? ws : []);
    } catch {
      setWorkspaces([]);
    }
  }, []);

  useEffect(() => {
    // Reload when a settings card the person answered changed something (settings:changed).
    const load = () => void window.sideboard.getAppSettings().then((s) => {
      setShowCost(Boolean(s.advanced?.showCost));
      applyChatTextScale(resolveChatTextScale(s.advanced?.chatTextScale));
      setFollowUpBehavior(s.advanced?.followUpBehavior === 'queue' ? 'queue' : 'steer');
      setAgentDoneSound(
        isAgentDoneSound(s.advanced?.agentDoneSound) ? s.advanced.agentDoneSound : 'none',
      );
      setWakeOnGithubEdgesAllowed(Boolean(s.advanced?.wakeOrchestratorOnGithubEdges)); setProjectReviewLabels(projectReviewLabelsFromSettings(s.projects));
    });
    load();
    return window.sideboard.onAppSettingsChanged(load);
  }, []);

  useEffect(() => {
    let cancelled = false;
    function loadGithubLogin() {
      void window.sideboard
        .getGitHubStatus()
        .then((status) => {
          if (!cancelled) setGithubLogin(status.login);
        })
        .catch(() => {
          if (!cancelled) setGithubLogin(null);
        });
    }
    loadGithubLogin();
    const interval = window.setInterval(loadGithubLogin, 5 * 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [settingsOpen]);

  useEffect(() => {
    if (!settingsOpen) return;
    void refresh();
  }, [settingsOpen, refresh]);

  const notifySoccerNickname = useCallback((title: string | null | undefined) => {
    if (!title?.trim()) return;
    const team = lookupSoccerTeam(title);
    if (!team) return;
    setTeamToasts((prev) => [
      ...prev,
      { id: crypto.randomUUID(), team },
    ]);
  }, []);

  const dismissTeamToast = useCallback((id: string) => {
    setTeamToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const upsertThread = useCallback((thread: Thread) => {
    rememberFull(thread);
    commitThreadLists(
      applyThreadToLists(
        { threads: threadsRef.current, archived: archivedRef.current },
        thread,
        thread.id,
      ),
    );
  }, [commitThreadLists, rememberFull]);

  const selectCreatedThread = useCallback(
    (thread: Thread) => {
      // Same focus path as CreateModal → ticket/branch create.
      upsertThread(thread);
      notifySoccerNickname(thread.title);
      void refresh();
      setSelectedId(thread.id);
      setView('thread');
      setMultiSelected(new Set([thread.id]));
      setLeftSidebarOpen(true);
    },
    [upsertThread, notifySoccerNickname, refresh],
  );

  useEffect(() => {
    void window.sideboard.getRepoPath().then(async (p) => {
      const path = typeof p === 'string' ? p.trim() : '';
      if (!path || path === '/') {
        setRepoPath('');
        if (path === '/') void window.sideboard.setRepoPath('').catch(() => undefined);
        return;
      }
      const listed = await window.sideboard.listWorkspaces().catch(() => [] as Workspace[]);
      const key = path.replace(/\/+$/, '');
      setRepoPath(listed.some((ws) => ws.path.replace(/\/+$/, '') === key) ? path : '');
    });
    void refresh();
    const pendingLive = { current: [] as LivePaintOp[] };
    let liveRaf = 0;
    const flushLive = () => {
      liveRaf = 0;
      const ops = pendingLive.current;
      pendingLive.current = [];
      if (ops.length === 0) return;
      livePaintStore.apply(ops);
    };
    const queueLive = (op: LivePaintOp) => {
      pendingLive.current.push(op);
      if (liveRaf) return;
      liveRaf = requestAnimationFrame(flushLive);
    };
    const scheduler = createThreadRefreshScheduler({
      refreshAll: () => {
        void refresh();
      },
      refreshOne: (id) => {
        void refreshThread(id);
      },
      debounceMs: 300,
    });
    const offThreads = window.sideboard.onThreadsChanged(() => {
      scheduler.schedule('full');
    });
    const offEvents = window.sideboard.onEvent((event: OrchestratorEvent) => {
      if (event.type === 'turn_output') {
        queueLive({
          kind: 'output',
          threadId: event.threadId,
          event: event.event,
        });
        return;
      }
      if (event.type === 'turn_started') {
        queueLive({ kind: 'started', threadId: event.threadId });
        return;
      }
      if (event.type === 'turn_finished') {
        playAgentDoneSound(agentDoneSoundRef.current);
        // Keep the streamed bubble until this thread's persisted message lands
        void refreshThread(event.threadId).then(() => {
          queueLive({ kind: 'clear', threadId: event.threadId });
        });
        return;
      }
      if (event.type === 'context_compacted') {
        void refresh();
        return;
      }
      if (event.type === 'quota_failover') {
        void refresh().then(() => {
          if (!event.toThreadId) return;
          setSelectedId(event.toThreadId);
          void refreshThread(event.toThreadId);
        });
        return;
      }
      if (
        event.type === 'status_changed' ||
        event.type === 'queue_changed' ||
        event.type === 'dev_server_started' ||
        event.type === 'dev_server_stopped' ||
        event.type === 'error'
      ) {
        scheduler.schedule('status', event.threadId);
      }
    });
    const dismissedKey = 'sideboard.dismissedUpdateVersion';
    const isDismissed = (version: string) => {
      try {
        return localStorage.getItem(dismissedKey) === version;
      } catch {
        return false;
      }
    };
    const offAvailable = window.sideboardUpdate.onAvailable((info) => {
      if (isDismissed(info.version)) return;
      setAppUpdate((prev) =>
        prev?.phase === 'ready' && prev.version === info.version
          ? prev
          : { phase: 'available', version: info.version },
      );
    });
    const offReady = window.sideboardUpdate.onReady((info) => {
      // Always surface "ready" even if the earlier available toast was dismissed.
      setAppUpdate({ phase: 'ready', version: info.version });
    });
    const offUpdateError = window.sideboardUpdate.onError(() => {
      setAppUpdate((prev) => (prev?.phase === 'available' ? null : prev));
    });
    const offOpenSettings = window.sideboardUpdate.onOpenSettings(() => {
      openSettings('agents', settingsFocusProjectRef.current);
    });
    const offQuoteSelection = window.sideboardUpdate.onQuoteSelection?.((text) => {
      if (!text.trim()) return;
      setPrefill(text);
    });
    const offFindChat = window.sideboardUpdate.onFindChat?.((text) => {
      setFindChatCmd({ nonce: Date.now(), query: typeof text === 'string' ? text : '' });
    });
    return () => {
      if (liveRaf) cancelAnimationFrame(liveRaf);
      scheduler.dispose();
      offThreads();
      offEvents();
      offAvailable();
      offReady();
      offUpdateError();
      offOpenSettings();
      offQuoteSelection?.();
      offFindChat?.();
    };
  }, [refresh, refreshThread, livePaintStore]);

  // Follow open PRs (external merges purple + auto-archive) and closed ones (a
  // reopened PR leaves Closed and returns to the Board). See lib/pr-state-sync.
  const prSync = useRef<PrStateSync | null>(null);
  prSync.current ??= new PrStateSync({
    getPrMeta: (id) => window.sideboard.getPrMeta(id),
    isHidden: () => document.visibilityState === 'hidden',
  });
  useEffect(() => {
    void prSync.current!.setThreads(threads.filter((t) => !isGlobalThread(t)));
  }, [threads]);
  useEffect(() => {
    const sync = prSync.current!;
    const onVisible = () => {
      if (document.visibilityState === 'visible') void sync.syncAll();
    };
    const onFocus = () => void sync.syncAll();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocus);
    const timers = (['open', 'closed'] as const).map((kind) =>
      window.setInterval(() => void sync.sync(kind, 'all'), PR_SYNC_INTERVAL_MS[kind]),
    );
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
      timers.forEach((id) => window.clearInterval(id));
    };
  }, []);

  useTicketBlockerSync(threads);

  const selected = useMemo(() => {
    if (!selectedId) return null;
    const cached = fullByIdRef.current.get(selectedId);
    if (cached) return cached;
    return threads.find((t) => t.id === selectedId) ?? archived.find((t) => t.id === selectedId) ?? null;
  }, [threads, archived, selectedId, selectedRev]);
  const settingsFocusProjectRef = useRef<string | null>(null); // ⌘, project; the menu listener mounts once
  settingsFocusProjectRef.current = settingsFocusProject(view, selected, workspaces);

  const holdCreateOverlay = shouldHoldCreateOverlay({
    paneProgress,
    selected,
  });

  useEffect(() => {
    if (!paneProgress?.awaitingFirstPrompt || !paneProgress.threadId) return;
    const t =
      threads.find((x) => x.id === paneProgress.threadId) ??
      archived.find((x) => x.id === paneProgress.threadId);
    if (!t) return;
    if (threadHasVisibleFirstTurn(t)) {
      setPaneProgress(null);
    }
  }, [threads, archived, paneProgress]);

  const rightSidebarWorktreeKey = useMemo(() => {
    if (!selected || isGlobalThread(selected)) return null;
    return selected.worktreePath?.trim() || null;
  }, [selected]);

  // Restore per-worktree open/closed + width when switching worktrees.
  useEffect(() => {
    if (!rightSidebarWorktreeKey) return;
    setRightSidebarOpen(readRightSidebarOpen(rightSidebarWorktreeKey));
    setRightSidebarWidth(
      readRightSidebarWidth(rightSidebarWorktreeKey, RIGHT_SIDEBAR_DEFAULT),
    );
  }, [rightSidebarWorktreeKey]);

  // At most three columns by default: while an artifact column is open beside the chat,
  // the workspace sidebar steps aside. Bringing it back there is remembered app-wide
  // (`besideArtifact`), so later artifacts and chat switches keep it; closing it there
  // forgets it. `rightPeek` is this view only (setup failed, checks red, a folder link, the phone).
  const [artifactColumnOpen, setArtifactColumnOpen] = useState(false);
  const [rightPeek, setRightPeek] = useState(false);
  const [besideArtifact, setBesideArtifact] = useState(readRightSidebarBesideArtifact);
  useEffect(() => {
    if (!artifactColumnOpen) setRightPeek(false);
  }, [artifactColumnOpen]);
  useEffect(() => {
    setRightPeek(false);
  }, [selectedId]);

  /** Orchestration chats have no worktree — Changes/Files/Terminal sidebar is N/A. */
  const showRightSidebar = Boolean(selected && !isGlobalThread(selected));
  const rightSidebarVisible = isRightSidebarShown({
    available: showRightSidebar,
    artifactColumnOpen,
    open: rightSidebarOpen,
    peek: rightPeek,
    besideArtifact,
  });
  const rail = useRightSidebarRail({ selected, threadsRef, worktreeKey: rightSidebarWorktreeKey, visible: rightSidebarVisible, artifactColumnOpen, setRightPeek, rightSidebarOpen, besideArtifact, setRightSidebarOpen, setBesideArtifact });

  const persistRightSidebarWidth = useCallback(
    (width: number) => {
      writeRightSidebarWidth(rightSidebarWorktreeKey, width);
    },
    [rightSidebarWorktreeKey],
  );

  // File tabs are scoped to the active worktree; URL tabs stay open across worktrees.
  useEffect(() => {
    setOpenFiles([]);
    setOpenFilePath(null);
    setRevealDirectory(null);
  }, [selected?.worktreePath]);

  const revealDirectoryInFiles = useCallback(
    (path: string) => {
      rail.reveal('link');
      setRevealDirectory({ path, nonce: Date.now() });
    },
    [rail.reveal],
  );

  usePhoneOpenFile(selectedId, selected?.worktreePath, (id) => onSelect(id, false), openFile, revealDirectoryInFiles);
  usePhoneSelectArtifact((id) => onSelect(id, false));
  useDeepLinkChat(threads.length > 0, openThreadByRef);

  const orgThreads = useMemo(() => [...threads, ...archived], [threads, archived]);
  const children = useMemo(
    () => (selected ? orgRosterChildren(orgThreads, selected) : []),
    [orgThreads, selected],
  );

  const worktreeChats = useMemo(() => {
    if (!selected) return [];
    if (isGlobalThread(selected)) {
      const siblings = threads.filter((t) => t.repoPath === GLOBAL_WORKSPACE_ID);
      return orderWorktreeChatsForKey(siblings, GLOBAL_WORKSPACE_ID);
    }
    const siblings = threads.filter((t) =>
      sameWorktreePath(t.worktreePath, selected.worktreePath),
    );
    return orderWorktreeChatsForKey(siblings, unreadWorktreeKey(selected));
  }, [threads, selected]);

  useEffect(() => {
    if (!selected) return;
    const key = isGlobalThread(selected)
      ? GLOBAL_WORKSPACE_ID
      : unreadWorktreeKey(selected);
    if (key) writeLastWorktreeChatId(key, selected.id);
  }, [selected?.id, selected?.worktreePath, selected?.repoPath]);

  const knownWorkspaces = useMemo(() => {
    const byPath = new Map<string, Workspace>();
    for (const ws of workspaces) {
      if (!ws.path || ws.path === GLOBAL_WORKSPACE_ID || byPath.has(ws.path)) continue;
      byPath.set(ws.path, ws);
    }
    for (const t of threads) {
      if (!t.repoPath || t.repoPath === GLOBAL_WORKSPACE_ID || byPath.has(t.repoPath)) continue;
      const name = t.repoPath.split('/').filter(Boolean).pop() || t.repoPath;
      byPath.set(t.repoPath, {
        path: t.repoPath,
        name,
        addedAt: t.createdAt,
      });
    }
    if (repoPath && repoPath !== GLOBAL_WORKSPACE_ID && !byPath.has(repoPath)) {
      const name = repoPath.split('/').filter(Boolean).pop() || repoPath;
      byPath.set(repoPath, {
        path: repoPath,
        name,
        addedAt: new Date().toISOString(),
      });
    }
    return [...byPath.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [workspaces, threads, repoPath]);

  useEffect(() => {
    setOpenFilePath(null);
  }, [selectedId]);

  // Each chat's side column (open tabs, closes) restores from this once it is read.
  useEffect(() => {
    void loadChatPaneLedgers();
  }, []);

  // Seen marks are shared with the phone (core store/chat-seen.ts). Load them,
  // re-render on change, and refresh when the window comes back (the phone
  // may have opened chats meanwhile).
  useEffect(() => {
    const off = subscribeChatSeen(() => setUnreadEpoch((n) => n + 1));
    void loadChatSeen();
    const onFocus = () => void loadChatSeen();
    window.addEventListener('focus', onFocus);
    return () => {
      off();
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  // While a chat is open, keep it marked seen so finishes while watching
  // don't light up the nested row when you navigate away.
  useEffect(() => {
    if (view !== 'thread' || !selectedId) return;
    const selectedThread =
      threads.find((t) => t.id === selectedId) ??
      archived.find((t) => t.id === selectedId);
    if (!selectedThread) return;
    markChatSeen(selectedThread);
  }, [view, selectedId, threads, archived]);

  // A PR waiting on your review makes its chat ready for review on every surface.
  const reviewSnapshot = useNeedsYouReviews();
  useEffect(() => {
    setReviewRequestedChatIds(reviewRequestedChatIds(reviewSnapshot.prs, threads));
  }, [reviewSnapshot.prs, threads]);

  // The dock badge is the Needs you count: the same number as the sidebar's Needs you row.
  const needsYouCount = useNeedsYouCount(threads, archived);
  useEffect(() => {
    void window.sideboard.setDockBadge?.(needsYouCount, view === 'thread' ? selectedId : null);
  }, [needsYouCount, selectedId, view]);

  function onSelect(id: string, multi: boolean) {
    setView('thread');
    setSelectedId(id);
    void refreshThread(id);
    const selectedThread = threads.find((t) => t.id === id);
    if (selectedThread && !multi) markChatSeen(selectedThread);
    if (!multi) {
      setMultiSelected(new Set([id]));
      return;
    }
    setMultiSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const scheduleThis = useScheduleThis({ setView, setSelectedId, threadsRef, archivedRef, refresh, onSelect });
  function markArchiving(ids: string[], add: boolean): number {
    const next = new Set(archivingIdsRef.current);
    for (const id of ids) {
      if (add) next.add(id);
      else next.delete(id);
    }
    archivingIdsRef.current = next;
    startTransition(() => {
      setArchivingIds(next);
    });
    return next.size;
  }

  function syncArchiveOverlayHint(label?: string) {
    if (!archiveOverlayHeld.current) return;
    const n = archivingIdsRef.current.size;
    startTransition(() => {
      setPaneProgress((prev) => ({
        mode: 'archive',
        repoName: label?.trim() || prev?.repoName || 'Workspace',
        selectionHint:
          n > 1 ? `${n} workspaces` : n === 1 ? 'removing workspace' : null,
      }));
    });
  }

  /**
   * Archive one or more chats. Several worktrees can tear down at once;
   * git worktree remove is serialized per repo. When the open chat’s worktree
   * is removed, leave immediately and show progress in the empty pane — do not
   * steal the pane if a different worktree is being archived.
   */
  async function archiveThreadsAndRefresh(
    ids: string[],
    meta?: { title?: string; removesWorktree?: boolean },
  ) {
    const uniqueIds = [...new Set(ids.filter(Boolean))];
    if (uniqueIds.length === 0) return;

    const first =
      threads.find((t) => t.id === uniqueIds[0]) ??
      archived.find((t) => t.id === uniqueIds[0]) ??
      null;
    const label =
      meta?.title?.trim() ||
      first?.title?.trim() ||
      first?.branchName?.replace(/^thread\//, '') ||
      'Workspace';
    const removesWorktree = meta?.removesWorktree !== false;
    const idSet = new Set(uniqueIds);
    const leavesSelection =
      (selectedId != null && idSet.has(selectedId)) ||
      [...multiSelected].some((id) => idSet.has(id));

    markArchiving(uniqueIds, true);

    // Tear-down of the open chat: leave immediately + inline progress.
    if (removesWorktree && leavesSelection) {
      archiveOverlayHeld.current = true;
      setSelectedId(null);
      setMultiSelected(new Set());
      setView('thread');
      syncArchiveOverlayHint(label);
    } else if (removesWorktree && archiveOverlayHeld.current) {
      syncArchiveOverlayHint(label);
    } else if (!removesWorktree && leavesSelection) {
      // Closing one tab among siblings — switch away without a progress pane.
      const sibling = threads.find(
        (t) =>
          !idSet.has(t.id) &&
          first != null &&
          t.worktreePath.replace(/\/$/, '') ===
            first.worktreePath.replace(/\/$/, ''),
      );
      if (sibling) {
        setSelectedId(sibling.id);
        setMultiSelected(new Set([sibling.id]));
      } else {
        setSelectedId(null);
        setMultiSelected(new Set());
        setView('board');
      }
    }

    let alerted = false;
    try {
      const results = await Promise.allSettled(
        uniqueIds.map((id) => window.sideboard.archiveThread(id)),
      );
      await refresh();
      const failed = results.find(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      if (failed) {
        const err = failed.reason;
        window.alert(err instanceof Error ? err.message : String(err));
        alerted = true;
        throw err instanceof Error ? err : new Error(String(err));
      }
    } catch (err) {
      if (!alerted) {
        window.alert(err instanceof Error ? err.message : String(err));
      }
      throw err;
    } finally {
      const remaining = markArchiving(uniqueIds, false);
      if (remaining === 0 && archiveOverlayHeld.current) {
        archiveOverlayHeld.current = false;
        setPaneProgress((prev) => (prev?.mode === 'archive' ? null : prev));
        if (selectedIdRef.current == null) {
          setView('board');
          setSelectedId(null);
        }
      } else if (archiveOverlayHeld.current) {
        syncArchiveOverlayHint();
      }
    }
  }

  async function removeWorkspaceAndRefresh(path: string) {
    const key = path.replace(/\/+$/, '');
    const inWorkspace = threads.filter((t) => t.repoPath.replace(/\/+$/, '') === key);
    const name = path.split('/').filter(Boolean).pop() || path;
    setPaneProgress({
      mode: 'remove',
      repoName: name,
      selectionHint:
        inWorkspace.length > 0
          ? `${inWorkspace.length} thread${inWorkspace.length === 1 ? '' : 's'}`
          : 'sidebar',
    });
    setSelectedId(null);
    setMultiSelected(new Set());
    setView('thread');

    const workspaceIds = inWorkspace.map((t) => t.id);
    markArchiving(workspaceIds, true);

    try {
      // Remove first so the tombstone records the main checkout before archive deletes the worktree.
      await window.sideboard.removeWorkspace(path);
      const repoKey = repoPath.replace(/\/+$/, '');
      let clearRepo = repoKey === key || path === '/';
      if (!clearRepo && repoKey) {
        const listed = await window.sideboard.listWorkspaces().catch(() => null);
        if (listed) clearRepo = !listed.some((ws) => ws.path.replace(/\/+$/, '') === repoKey);
      }
      if (clearRepo) {
        setRepoPath('');
        try {
          await window.sideboard.setRepoPath('');
        } catch {
          // ignore
        }
      }
      await refreshWorkspaces();
      await refresh();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      markArchiving(workspaceIds, false);
      setPaneProgress((prev) => (prev?.mode === 'remove' ? null : prev));
      setView('board');
      setSelectedId(null);
    }
  }

  function showBoard() {
    setView('board');
    setSelectedId(null);
  }

  function openThreadByRef(threadRef: string) {
    const ref = threadRef.trim();
    if (!ref) return;
    const match =
      threads.find(
        (t) => t.id === ref || t.id.startsWith(ref) || t.branchName === ref || t.title === ref,
      ) ?? null;
    if (!match) {
      window.alert(`Thread not found: ${ref}`);
      return;
    }
    setSelectedId(match.id);
    setView('thread');
    setMultiSelected(new Set([match.id]));
    void refreshThread(match.id);
  }

  const onWorktreeSortChange = useCallback((mode: WorktreeSortMode) => {
    setWorktreeSort(mode);
    writeWorktreeSort(mode);
  }, []);

  const onWorktreeOwnershipChange = useCallback((filter: BoardOwnershipFilter) => {
    setWorktreeOwnership(filter);
    writeWorktreeOwnership(filter);
  }, []);

  function openCreate(forRepo?: string, mode: CreateRequestMode = 'quick', extras?: Pick<CreateState, 'openPicker' | 'stayOnBoard'>) {
    const route = routeCreateRequest(forRepo, mode, extras);
    // New orchestration is a request to the lead (Next 5); the sidebar Orchestration + is the dialog.
    if (route.to === 'lead') return void window.sideboard.ensureLeadAgent().then((t) => openThread(t.id));
    setCreateState(route.state);
  }

  const appClass = [
    'app',
    view === 'thread' && selected && showRightSidebar ? 'with-right' : '',
    leftSidebarOpen ? '' : 'left-collapsed',
  ]
    .filter(Boolean)
    .join(' ');

  const openThread = (id: string) => {
    setSelectedId(id);
    setView('thread');
    setMultiSelected(new Set([id]));
    void refreshThread(id);
  };
  const showPage = (page: AppView) => {
    setView(page);
    setSelectedId(null);
  };
  // A clicked desktop notification: its chat, or Needs you for a burst.
  useOpenAttention(threads.length > 0, openThread, () => showPage('needs-you'));

  const chatNav = useChatHistoryNav({ selectedId, inChat: view === 'thread', exists: (id) => threads.some((t) => t.id === id), open: openThreadByRef });
  const appStyle = {
    '--left-sidebar-width': `${leftSidebarWidth}px`,
    '--right-sidebar-width': `${rightSidebarWidth}px`,
  } as CSSProperties;

  return (
    <ShowCostProvider showCost={showCost}>
    <FollowUpBehaviorProvider followUpBehavior={followUpBehavior}>
    <LivePaintProvider store={livePaintStore}>
    <PrViewerProvider login={githubLogin} reviewLabels={projectReviewLabels}>
    <ChatPreviewProvider threads={threads} archived={archived} onOpen={openThreadByRef} onOpenPr={openPrForThread}>
    <div className={appClass} style={appStyle}>
      {leftSidebarOpen && (
        <div className="sidebar-slot">
          <Sidebar
            threads={threads}
            archived={archived}
            selectedId={selectedId}
            view={view}
            multiSelected={multiSelected}
            repoPath={repoPath}
            workspaces={workspaces}
            onShowBoard={showBoard}
            onShowNeedsYou={() => showPage('needs-you')}
            onShowOrgChart={() => showPage('org-chart')}
            onShowAutomations={() => showPage('automations')}
            onSelect={onSelect}
            onNew={(path, mode) => openCreate(path, mode ?? 'quick')}
            onPickRepo={() =>
              void window.sideboard.pickRepoPath().then(async (p) => {
                if (!p) return;
                setRepoPath(p);
                await window.sideboard.addWorkspace(p);
                await refreshWorkspaces();
                await refresh();
              })
            }
            onArchive={(ids, meta) => archiveThreadsAndRefresh(ids, meta)}
            archivingIds={archivingIds}
            onRemoveWorkspace={removeWorkspaceAndRefresh}
            worktreeSort={worktreeSort}
            onWorktreeSortChange={onWorktreeSortChange}
            ownership={worktreeOwnership}
            onOwnershipChange={onWorktreeOwnershipChange}
            githubLogin={githubLogin}
            projectReviewLabels={projectReviewLabels}
            onOpenPr={openPrForThread}
            onMarkUnread={(thread) => { markChatUnread(thread); }}
            onRenameChat={(id, title) => void window.sideboard.renameThread(id, title).then(() => refresh())}
            onSetWorkspaceTags={(id, tags) => {
              void window.sideboard.setWorkspaceTags(id, tags).then(() => refresh()).catch((err: unknown) => {
                window.alert(err instanceof Error ? err.message : String(err));
              });
            }}
            onCloseChat={(chat) => void archiveThreadsAndRefresh([chat.id], { title: chat.title?.trim() || 'Untitled', removesWorktree: false })}
            onAddAgent={(fromThreadId, opts) => {
              void window.sideboard
                .createChatTab({ fromThreadId, ...opts })
                .then(selectCreatedThread)
                .catch((err: unknown) => {
                  window.alert(err instanceof Error ? err.message : String(err));
                });
            }}
            onToggleSidebar={toggleLeftSidebar}
            onOpenSettings={() => openSettings()}
            onOpenProjectSettings={(repoPath) => openSettings('agents', repoPath)}
            historyNav={chatNav.buttons}
          />
          <PanelResizeHandle
            edge="right"
            value={leftSidebarWidth}
            min={LEFT_SIDEBAR_MIN}
            max={LEFT_SIDEBAR_MAX}
            onChange={setLeftSidebarWidth}
            onChangeEnd={persistLeftSidebarWidth}
          />
        </div>
      )}

      {(view === 'board' || view === 'needs-you') && (
        <GlobalBoard
          needsYouOpen={view === 'needs-you'}
          threads={threads}
          archived={archived}
          workspaces={workspaces}
          runtime={runtime}
          selectedId={selectedId}
          onOpenThread={openThread}
          onCreatedThread={selectCreatedThread}
          worktreeSort={worktreeSort}
          onWorktreeSortChange={onWorktreeSortChange}
          ownership={worktreeOwnership}
          onOwnershipChange={onWorktreeOwnershipChange}
          githubLogin={githubLogin}
          projectReviewLabels={projectReviewLabels}
          onRefresh={() => {
            void refresh();
            void prSync.current?.syncAll();
          }}
          onAddToBoard={() =>
            openCreate(repoPath || undefined, 'quick', { stayOnBoard: true })
          }
          onNew={(path, mode) => openCreate(path, mode ?? 'quick')}
          onArchive={(ids, meta) => archiveThreadsAndRefresh(ids, meta)}
          archivingIds={archivingIds}
          leftSidebarToggle={!leftSidebarOpen ? <SidebarToggle side="left" open={false} onClick={toggleLeftSidebar} /> : undefined}
        />
      )}
      {view === 'org-chart' && <OrgChartView threads={orgThreads} leftSidebarOpen={leftSidebarOpen} onToggleLeftSidebar={toggleLeftSidebar} onOpenThread={openThread} />}
      {view === 'automations' && <AutomationsView leftSidebarOpen={leftSidebarOpen} onToggleLeftSidebar={toggleLeftSidebar} scheduleRequest={scheduleThis.scheduleRequest} onScheduleRequestConsumed={scheduleThis.clearScheduleRequest} onOpenThread={scheduleThis.openAutomationChat} />}
      {view === 'thread' && selected && !holdCreateOverlay && (
        <div
          className={`thread-workspace${
            showRightSidebar && rightSidebarVisible ? ' has-right' : ''
          }`}
        >
          {(() => {
            const leftToggle = !leftSidebarOpen ? (
              <SidebarToggle side="left" open={false} onClick={toggleLeftSidebar} />
            ) : undefined;
            // Open: the toggle moves into the workspace sidebar's header (same screen spot).
            const rightToggle = showRightSidebar && !rightSidebarVisible ? (
              <>
                <RightSidebarSummary thread={selected} setupState={rail.setupState} onOpen={rail.openTo} onOpenPr={openPrPage} />
                <SidebarToggle side="right" open={false} onClick={rail.toggle} />
              </>
            ) : undefined;
            const threadPanelProps = {
              worktreeChats,
              onRefresh: () => void refresh(),
              onSelectChat: (id: string, created?: Thread) => {
                if (created) {
                  selectCreatedThread(created);
                  return;
                }
                openThread(id);
              },
              onLeaveThread: showBoard,
              onArchiveThread: (id: string, meta?: { title?: string; removesWorktree?: boolean }) =>
                archiveThreadsAndRefresh([id], meta),
              composerPrefill: prefill,
              onComposerPrefillConsumed: () => setPrefill(undefined),
              findChatCmd,
              onFindChatConsumed: () => setFindChatCmd(null),
              leftSidebarToggle: leftToggle,
              rightSidebarToggle: rightToggle,
              onOpenThreadLink: openThreadByRef, onScheduleThis: scheduleThis.openScheduleThis,
            };
            const urlPreviewProps = {
              openUrls,
              openUrl,
              onSelectUrl: selectPreviewUrl,
              onCloseUrl: closePreviewUrl,
              onNavigateUrl: navigatePreviewUrl,
              onShowChat: () => {
                setOpenFilePath(null);
                setOpenUrl(null);
                setChangesOpen(false);
                setPrPageOpen(false);
              },
              urlPreviewSuspended: settingsOpen || frameAsking, // a native view would cover the dialog
              prPageOpen,
              onSelectPrPage: openPrPage,
              onClosePrPage: closePrPage,
            };
            const filePaneProps = { openFilePath, openFileReveal, openFiles, openFileView, onSelectFile: openFile, onCloseFile: closeFile };
            return selected.sourceType === 'orchestration' || isGlobalThread(selected) ? (
            <OrchestratorPanel
              key={selected.id}
              thread={selected}
              childThreads={children}
              orgThreads={orgThreads}
              worktreeChats={worktreeChats}
              onRefresh={() => void refresh()}
              onSelectChild={openThread}
              onShowOrgChart={() => showPage('org-chart')}
              onSelectChat={(id, created) => {
                if (created) {
                  selectCreatedThread(created);
                  return;
                }
                openThread(id);
              }}
              onLeaveThread={showBoard}
              composerPrefill={prefill}
              onComposerPrefillConsumed={() => setPrefill(undefined)}
              findChatCmd={findChatCmd}
              onFindChatConsumed={() => setFindChatCmd(null)}
              leftSidebarToggle={leftToggle}
              rightSidebarToggle={rightToggle}
              onOpenThreadLink={openThreadByRef} onScheduleThis={scheduleThis.openScheduleThis}
              {...urlPreviewProps}
              {...filePaneProps}
            />
          ) : (
            <ThreadPanel
              key={selected.id}
              onRightColumnChange={setArtifactColumnOpen} artifactSplit={rightSidebarVisible}
              thread={selected}
              {...filePaneProps}
              changesOpen={changesOpen}
              changesPath={changesPath}
              changesDiffScope={changesDiffScope}
              changesCommitSha={changesCommitSha}
              changesDiffBase={changesDiffBase}
              onRevealDirectory={revealDirectoryInFiles}
              onSelectChanges={selectChangesTab}
              onCloseChanges={closeChanges}
              fileChanges={fileChanges}
              {...urlPreviewProps}
              {...threadPanelProps}
              belowTabs={<ConnectedOrchestratorBar thread={selected} threads={threads} archived={archived} onOpen={openThreadByRef} />}
            />
          );
          })()}
          {showRightSidebar && rightSidebarVisible && (
            <div className="right-sidebar-slot">
              <PanelResizeHandle
                edge="left"
                value={rightSidebarWidth}
                min={RIGHT_SIDEBAR_MIN}
                max={RIGHT_SIDEBAR_MAX}
                onChange={setRightSidebarWidth}
                onChangeEnd={persistRightSidebarWidth}
              />
              <RightSidebar
                key={selected.worktreePath.replace(/\/$/, '') || selected.id}
                sidebarToggle={<SidebarToggle side="right" open onClick={rail.toggle} />}
                thread={selected}
                onRefresh={() => void refresh()}
                onArchiveThread={(id, meta) =>
                  archiveThreadsAndRefresh([id], meta)
                }
                archiving={selected ? archivingIds.has(selected.id) : false}
                openFilePath={openFilePath}
                changesPath={changesPath}
                onOpenFile={openFile}
                revealDirectory={revealDirectory} focusRequest={rail.focus}
                onFileChanges={onFileChanges}
                onSelectChat={(id, created) => {
                  if (created) {
                    selectCreatedThread(created);
                    return;
                  }
                  openThread(id);
                }}
                onAskAboutFile={(path) =>
                  setPrefill(`Look at the changes in ${path} and suggest next steps.`)
                }
                onAddReference={(att: ThreadAttachment) => {
                  void (async () => {
                    const latest = await window.sideboard.getThread(selected.id);
                    const next = [
                      ...(latest?.attachments ?? selected.attachments ?? []),
                      att,
                    ];
                    await window.sideboard.setAttachments(selected.id, next);
                    void refresh();
                  })().catch((err) => window.alert(err instanceof Error ? err.message : String(err)));
                }}
                onOpenPr={openPrPage} wakeOnGithubEdgesAllowed={wakeOnGithubEdgesAllowed}
              />
            </div>
          )}
        </div>
      )}
      {view === 'thread' && holdCreateOverlay && paneProgress && (
        <div className="panel thread-panel is-processing">
          <div className="chat">
            <div className="chat-empty">
              <CreateProcessingOverlay
                variant="inline"
                mode={paneProgress.mode}
                repoName={paneProgress.repoName}
                selectionHint={
                  paneProgress.awaitingFirstPrompt
                    ? paneProgress.selectionHint
                      ? `${paneProgress.selectionHint} · starting chat`
                      : 'Starting chat'
                    : paneProgress.selectionHint
                }
              />
              <h3>
                {paneProgress.mode === 'orchestration'
                  ? 'Opening orchestration'
                  : paneProgress.mode === 'archive'
                    ? archivingIds.size > 1
                      ? 'Removing workspaces'
                      : 'Removing workspace'
                    : paneProgress.mode === 'remove'
                      ? 'Removing project'
                      : paneProgress.mode === 'cowboy'
                        ? 'Starting chat'
                        : 'Creating workspace'}
              </h3>
              <p>
                {paneProgress.mode === 'orchestration'
                  ? 'Preparing the coordinator chat and sending your first message…'
                  : paneProgress.mode === 'archive'
                    ? archivingIds.size > 1
                      ? 'Tearing down workspaces — you can keep browsing while this finishes.'
                      : 'Tearing down the workspace — you can keep browsing while this finishes.'
                    : paneProgress.mode === 'remove'
                      ? 'Archiving threads and removing the project from the sidebar…'
                      : paneProgress.mode === 'cowboy'
                        ? 'Working in the project folder — you can keep browsing while this finishes.'
                        : paneProgress.awaitingFirstPrompt
                          ? 'Sending your first message — you can keep browsing while this finishes.'
                          : 'Creating your workspace — you can keep browsing while this finishes.'}
              </p>
            </div>
          </div>
        </div>
      )}

      {view === 'thread' && !selected && !paneProgress && (
        <div className="empty">
          Thread not found.{' '}
          <button onClick={showBoard}>Back to board</button>
        </div>
      )}

      {createState && (
        <CreateModal
          initialRepoPath={createState.repoPath}
          knownWorkspaces={knownWorkspaces}
          initialMode={createState.mode}
          newOrchestrator={createState.newOrchestrator}
          initialPickerOpen={createState.openPicker}
          onClose={() => setCreateState(null)}
          onWorkspacesChanged={() => {
            void refreshWorkspaces();
          }}
          onOpenIssues={() => {
            setCreateState(null);
            openSettings('issues');
          }}
          onCreateStart={(info) => {
            if (createState.stayOnBoard) return;
            setPaneProgress(info);
            setSelectedId(null);
            setView('thread');
            setMultiSelected(new Set());
          }}
          onCreateFailed={(message) => {
            setPaneProgress(null);
            setView('board');
            window.alert(message);
          }}
          onCreated={(thread, opts) => {
            upsertThread(thread);
            notifySoccerNickname(thread.title);
            void refresh();
            if (createState.stayOnBoard) {
              setPaneProgress(null);
              if (!opts?.stayOpen) setCreateState(null);
              return;
            }
            if (opts?.stayOpen) {
              setPaneProgress(null);
              return;
            }
            const awaitingFirstPrompt =
              Boolean(opts?.hasPrompt) && !threadHasVisibleFirstTurn(thread);
            if (awaitingFirstPrompt) {
              setPaneProgress((prev) =>
                prev
                  ? { ...prev, threadId: thread.id, awaitingFirstPrompt: true }
                  : {
                      mode:
                        thread.sourceType === 'orchestration'
                          ? 'orchestration'
                          : thread.cowboy
                            ? 'cowboy'
                            : 'create',
                      repoName:
                        thread.repoPath.split('/').filter(Boolean).pop() ||
                        thread.title ||
                        'Workspace',
                      selectionHint: 'Starting chat',
                      threadId: thread.id,
                      awaitingFirstPrompt: true,
                    },
              );
            } else {
              setPaneProgress(null);
            }
            setSelectedId(thread.id);
            setView('thread');
            setMultiSelected(new Set([thread.id]));
          }}
        />
      )}

      {readAloud.modal}

      {settingsOpen && (
        <SettingsModal
          initialNav={settingsInitialNav}
          initialProject={settingsInitialProject}
          sidebarProjectPaths={settingsPaths}
          archived={archived}
          onRestoreArchived={(id) => {
            void window.sideboard.restoreThread(id).then(() => {
              void refresh();
            });
          }}
          onPurgeArchived={(id) => {
            void window.sideboard.purgeThread(id, { deleteBranch: false }).then(() => {
              if (selectedIdRef.current === id) {
                setSelectedId(null);
                setView('thread');
                setMultiSelected(new Set());
              }
              fullByIdRef.current.delete(id);
              void refresh();
            });
          }}
          onClearOlderArchived={async (days) => {
            const result = await window.sideboard.cleanupHistory({
              purgeOlderThanDays: days,
            });
            if (selectedIdRef.current && result.purged.includes(selectedIdRef.current)) {
              setSelectedId(null);
              setView('thread');
              setMultiSelected(new Set());
            }
            for (const id of result.purged) fullByIdRef.current.delete(id);
            void refresh();
            return { purged: result.purged.length };
          }}
          onOpenArchived={(id) => {
            setSettingsOpen(false);
            openThread(id);
          }}
          onSettingsChange={(s) => {
            setShowCost(Boolean(s.advanced?.showCost));
            applyChatTextScale(resolveChatTextScale(s.advanced?.chatTextScale));
            setFollowUpBehavior(s.advanced?.followUpBehavior === 'queue' ? 'queue' : 'steer');
            setAgentDoneSound(
              isAgentDoneSound(s.advanced?.agentDoneSound) ? s.advanced.agentDoneSound : 'none',
            );
            setWakeOnGithubEdgesAllowed(Boolean(s.advanced?.wakeOrchestratorOnGithubEdges)); readAloud.applyFromSettings(s);
            setProjectReviewLabels(projectReviewLabelsFromSettings(s.projects));
          }}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {appUpdate && (
        <div className="update-banner" role="status">
          <div className="update-banner-text">
            <strong>{appUpdate.phase === 'ready' ? 'Update ready' : 'Update available'}</strong>
            <span>
              {appUpdate.phase === 'ready'
                ? `Sideboard ${appUpdate.version} is ready to install.`
                : `Sideboard ${appUpdate.version} is downloading in the background.`}
            </span>
          </div>
          <div className="update-banner-actions">
            {appUpdate.phase === 'ready' && (
              <button
                type="button"
                className="primary"
                onClick={() => void window.sideboardUpdate.install()}
              >
                Restart to update
              </button>
            )}
            <button
              type="button"
              className="update-banner-dismiss"
              title="Dismiss"
              aria-label="Dismiss update notification"
              onClick={() => {
                // Only snooze the "available" phase; ready should reappear next launch
                // until the user installs (or dismisses that banner for the session).
                if (appUpdate.phase === 'available') {
                  try {
                    localStorage.setItem('sideboard.dismissedUpdateVersion', appUpdate.version);
                  } catch {
                    /* ignore */
                  }
                }
                setAppUpdate(null);
              }}
            >
              ×
            </button>
          </div>
        </div>
      )}

      <TeamToastStack
        toasts={teamToasts}
        onDismiss={dismissTeamToast}
      />
    </div>
    </ChatPreviewProvider>
    </PrViewerProvider>
    </LivePaintProvider>
    </FollowUpBehaviorProvider>
    </ShowCostProvider>
  );
}
