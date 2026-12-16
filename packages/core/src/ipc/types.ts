import type {
  AdoptInput,
  AgentKind,
  AgentStatus,
  Autonomy,
  BranchInfo,
  ConductorWorkspace,
  CreateChatTabInput,
  CreateThreadInput,
  DiffResult,
  DiffScope,
  ForkChatTabInput,
  ForkThreadWorktreeInput,
  ThreadAttachment,
  IssueInfo,
  LandPreview,
  LandResult,
  OrchestratorEvent,
  OrchestratorRuntime,
  PrCheckRun,
  PrDetails,
  PrInfo,
  PrMeta,
  PrStack,
  Thread,
  ThreadOptionsPatch,
  WorktreeDirtyStat,
  AcpHarnessId,
} from '../types/thread.js';
import type { WorktreeFilesIpc } from './worktree-files-api.js';
import type { McpServersIpc } from './mcp-servers-api.js';
import type { McpUiIpc } from './mcp-ui-api.js';
import type { WindowDragIpc } from './window-drag-api.js';
import type { ThinkingEffort } from '../types/thinking-effort.js';
import type {
  AdvancedAppSettings,
  AppSettings,
  PublicAppSettings,
  BrightsyCloudConnectAgent,
  BrightsyHarnessSettings,
  ClaudeHarnessSettings,
  CliAgentKind,
  DefaultsSettingsPatch,
  GithubGitAuthMode,
  IssueSource,
} from '../store/app-settings.js';
import type { OptionalServiceId } from '../integrations/optional-services.js';
import type { OptionalServiceCliStatus } from '../integrations/optional-cli.js';
import type { Workspace } from '../store/workspaces.js';
import type { AddBoardPinInput, BoardPin, HomeBoardLoaded, NeedsYouReviewSnapshot } from '../board/home-board.js';
import type { BrightsyChatTargets } from '../agents/brightsy-targets.js';
import type { AgentModelInfo, CursorModelInfo } from '../agents/model-info.js';
import type { ClaudePlanUsage } from '../agents/claude-usage.js';
import type {
  AgentSetupActionResult,
  AgentSetupInfo,
} from '../agents/install.js';
import type { BrightsySession } from '../brightsy/accounts.js';
import type { GitHubStatus } from '../integrations/github.js';
import type { GitHostIpcApi } from './git-host-api.js';
import type { CaffeinateHoldState } from '../store/caffeinate-hold.js';
import type { SetupLogSnapshot } from '../store/setup-log.js';
import type { RunLogSnapshot } from '../store/run-log.js';
import type {
  CreateScheduledTaskInput,
  ScheduledTask,
  UpdateScheduledTaskPatch,
} from '../store/schedules.js';
import type { OrderIpc } from './order-api.js';
import type { HistorySearchIpc } from './history-search-api.js';
import type { ListenersIpc } from './listeners-api.js';
import type { SlackWorkspaceInfo } from '../slack/workspaces.js';
import type { ListIssuesOptions, ListIssuesResult } from '../integrations/issues.js';
import type { RelayAccountProvider } from '../relay/account-oauth.js';
import type { RemoteAccountIpc } from './remote-account-api.js';
import type { ConnectorIpc } from './connector-api.js';
import type { LeadSettingsIpc } from './lead-settings-api.js';
import type { LeadAgentInfo, LeadMemoryResult } from '../store/lead-agent.js';
/** Live status of the Brightsy cloud connect daemon in the desktop app. */
export interface CloudConnectStatus {
  enabled: boolean;
  running: boolean;
  agent: BrightsyCloudConnectAgent;
  endpoint: string | null;
  workspaces: Workspace[];
  lastError: string | null;
  lastLog: string | null;
}
import type { RemoteHostStatus, SlackListenStatus } from './listen-status.js';
export type { RemoteHostStatus, SlackListenStatus };
import type { SlackOrgIpc } from './slack-org.js';
import type { WorktreeOpener, WorktreeOpenerId } from './worktree-opener.js';
export type { WorktreeOpener, WorktreeOpenerId };
export interface IpcApi
  extends McpUiIpc, GitHostIpcApi, SlackOrgIpc, OrderIpc, RemoteAccountIpc, ConnectorIpc, LeadSettingsIpc, HistorySearchIpc,
    ListenersIpc, WindowDragIpc, WorktreeFilesIpc, McpServersIpc {
  detectAgents(): Promise<AgentStatus[]>;
  /** Install recipe + docs for Settings → Agents. */
  getAgentSetupInfo(agent: AgentKind): Promise<AgentSetupInfo>;
  /** Install a CLI agent (npm in-process or Terminal for curl installers). */
  installAgent(agent: AgentKind | AcpHarnessId): Promise<AgentSetupActionResult>;
  /** Open the agent’s login/auth command in the system terminal. */
  loginAgent(agent: AgentKind | AcpHarnessId): Promise<AgentSetupActionResult>;
  getAppSettings(): Promise<PublicAppSettings>;
  saveAppSettings(settings: AppSettings): Promise<PublicAppSettings>;
  updateAppEnvironment(patch: Record<string, string | null | undefined>): Promise<PublicAppSettings>;
  updateClaudeSettings(
    patch: Partial<ClaudeHarnessSettings> & { executablePath?: string | null },
  ): Promise<PublicAppSettings>;
  /** Persist a custom executable path for Claude / Codex / OpenCode / Brightsy. */
  updateAgentExecutable(
    agent: CliAgentKind,
    executablePath: string | null,
  ): Promise<PublicAppSettings>;
  /** Native file picker for a Claude Code executable override. */
  pickClaudeExecutable(): Promise<string | null>;
  /** Native file picker for a CLI agent executable override. */
  pickAgentExecutable(agent: CliAgentKind): Promise<string | null>;
  /** Absolute path for PATH `claude`, or null if missing. */
  resolveSystemClaudePath(): Promise<string | null>;
  /** Absolute path for PATH binary of a CLI agent, or null if missing. */
  resolveSystemAgentPath(agent: CliAgentKind): Promise<string | null>;
  /** Ensure `~/.claude/settings.json` exists and open it in the OS default app. */
  openClaudeUserSettings(): Promise<void>;
  listBrightsyChatTargets(): Promise<BrightsyChatTargets>;
  /** Models from `Cursor.models.list` for the composer picker. */
  listCursorModels(): Promise<CursorModelInfo[]>;
  /** Models from `codex debug models` for the composer picker. */
  listCodexModels(): Promise<AgentModelInfo[]>;
  /** Models from `opencode models` for the composer picker. */
  listOpencodeModels(): Promise<AgentModelInfo[]>;
  /**
   * Claude Code subscription windows (5-hour / weekly / per-model remaining).
   * Null when the account is API-key-only, logged out, or the usage API fails.
   */
  getClaudeUsage(refresh?: boolean): Promise<ClaudePlanUsage | null>;
  addManagedAccount(kind: 'claude' | 'codex', label: string): Promise<PublicAppSettings>;
  selectManagedAccount(kind: 'claude' | 'codex', accountId: string | null): Promise<PublicAppSettings>;
  removeManagedAccount(id: string): Promise<PublicAppSettings>;
  renameManagedAccount(id: string, label: string): Promise<PublicAppSettings>;
  loginManagedAccount(id: string): Promise<AgentSetupActionResult>;
  /** macOS Dock unread count. The open chat rides along so a focused window can skip that chat's banner. */
  setDockBadge(count: number, visibleThreadId?: string | null): Promise<void>;
  /** When the person last saw each chat (store/chat-seen.ts), by chat id. */
  getChatSeen(): Promise<Record<string, string>>;
  markChatSeen(id: string, at: string): Promise<boolean>;
  markChatUnseen(id: string): Promise<boolean>;
  /** One-time import of the desktop's older localStorage marks. */
  importChatSeen(map: Record<string, string>): Promise<number>;
  /** A desktop notification was clicked: call `takeOpenAttention` now. */
  onOpenAttention(listener: () => void): () => void;
  /** The clicked notification's destination (a chat, or Needs you when `chatId` is null), once. Null when none waits. */
  takeOpenAttention(): Promise<{ chatId: string | null } | null>;
  /** Brightsy login + connected teams (shared by CLI, Brightsy agent, and Claude MCP). */
  getBrightsySession(): Promise<BrightsySession>;
  /**
   * Auth for schema CMS pane (`@brightsy/client` in the renderer).
   * Returns null fields + reason when not logged in.
   */
  getBrightsyCmsAuth(): Promise<{
    endpoint: string;
    accessToken: string | null;
    accountId: string | null;
    accountSlug: string | null;
    reason?: string;
  }>;
  /** Connect/activate a team for CLI + MCP (same as connectBrightsyTeam). */
  switchBrightsyAccount(accountIdOrSlug: string): Promise<BrightsySession>;
  /** Connect a team for CLI + MCP; activates it as the CLI session. */
  connectBrightsyTeam(accountIdOrSlug: string): Promise<BrightsySession>;
  /** Disconnect a team from the shared CLI + MCP selection. */
  disconnectBrightsyTeam(accountIdOrSlug: string): Promise<BrightsySession>;
  /** Brightsy cloud remote orchestrator status (desktop daemon). */
  getCloudConnectStatus(): Promise<CloudConnectStatus>;
  /** Enable/disable cloud connect and optionally set the coordinator agent. */
  setCloudConnect(opts: {
    enabled?: boolean;
    agent?: BrightsyCloudConnectAgent;
  }): Promise<CloudConnectStatus>;
  updateBrightsySettings(
    patch: Partial<BrightsyHarnessSettings> & {
      cloudConnectAgent?: BrightsyCloudConnectAgent | null;
    },
  ): Promise<PublicAppSettings>;
  updateAdvancedSettings(patch: Partial<AdvancedAppSettings>): Promise<PublicAppSettings>;
  /**
   * Native picker → copy audio into app data and select Custom agent-done sound.
   * Returns null if the user cancels.
   */
  importAgentDoneSound(): Promise<PublicAppSettings | null>;
  /** Remove the imported custom agent-done sound (and switch off Custom if selected). */
  clearAgentDoneCustomSound(): Promise<PublicAppSettings>;
  /** Bytes for Preview / playback of the imported custom sound. */
  getAgentDoneCustomSound(): Promise<{
    name: string;
    mime: string;
    dataBase64: string;
  } | null>;
  updateIntegrationsSettings(patch: {
    linearApiKey?: string | null;
    issueSource?: IssueSource | null;
    slackClientId?: string | null;
    slackClientSecret?: string | null;
    slackAppToken?: string | null;
    slackListenEnabled?: boolean | null;
    mcpHttpEnabled?: boolean | null;
    mcpHttpPort?: number | null;
    mcpEdgeEnabled?: boolean | null;
    slackDeviceId?: string | null;
    slackDeviceLabel?: string | null; remoteRelayUrl?: string | null;
    githubGitAuthMode?: GithubGitAuthMode | null;
    githubPat?: string | null;
    abletimeAccessToken?: string | null;
    abletimeHost?: string | null;
    vercelToken?: string | null;
    supabaseAccessToken?: string | null;
  }): Promise<PublicAppSettings>;
  updateDefaultsSettings(patch: DefaultsSettingsPatch): Promise<PublicAppSettings>;
  updateProjectProfileSettings(
    repoPath: string,
    patch: import('../store/project-profile.js').ProjectProfilePatch,
  ): Promise<PublicAppSettings>;
  /** Machine-global GitHub status via `gh`. */
  getGitHubStatus(): Promise<GitHubStatus>;
  /** Connected Slack workspaces (no tokens). */
  getSlackWorkspaces(): Promise<SlackWorkspaceInfo[]>;
  /** Browser OAuth — opens Slack, waits for localhost callback. */
  startSlackOAuth(clientId?: string): Promise<SlackWorkspaceInfo[]>;
  /** Abort an in-progress Slack browser sign-in (closes the localhost waiter). */
  cancelSlackOAuth(): Promise<void>;
  disconnectSlackWorkspace(teamId: string): Promise<SlackWorkspaceInfo[]>;
  /** Browser OAuth — opens Linear, waits for localhost callback. */
  startLinearOAuth(): Promise<PublicAppSettings>;
  /** Abort an in-progress Linear browser sign-in (closes the localhost waiter). */
  cancelLinearOAuth(): Promise<void>;
  /** Revoke Linear OAuth (best-effort) and clear stored Linear credentials. */
  disconnectLinear(): Promise<PublicAppSettings>;
  /** Verify an AbleTime PAT / org key and store it. */
  connectAbleTime(input: {
    token: string;
    host?: string | null;
  }): Promise<PublicAppSettings>;
  startAbleTimeOAuth(host?: string | null): Promise<PublicAppSettings>;
  cancelAbleTimeOAuth(): Promise<void>;
  /** Clear the stored AbleTime token. */
  disconnectAbleTime(): Promise<PublicAppSettings>;
  /** Verify and store a Vercel / Supabase token. */
  connectOptionalService(input: {
    id: OptionalServiceId;
    token: string;
  }): Promise<PublicAppSettings>;
  /** Clear a stored optional-service token. */
  disconnectOptionalService(id: OptionalServiceId): Promise<PublicAppSettings>;
  /** PATH status for connector CLIs (`vercel`, `supabase`). */
  detectOptionalServiceClis(): Promise<OptionalServiceCliStatus[]>;
  /** `npm i -g` a missing connector CLI (same helper as Settings → Agents). */
  installOptionalServiceCli(id: OptionalServiceId): Promise<AgentSetupActionResult>;
  /**
   * Find or create an AbleTime task to track work against
   * (hosted MCP create_task / search_tasks).
   */
  ensureAbleTimeTask(input: {
    title: string;
    description?: string;
    projectId?: string;
  }): Promise<IssueInfo & { created: boolean }>;
  /** Sideboard Slack listen (DMs + @mentions → Global orchestrator). */
  getSlackListenStatus(): Promise<SlackListenStatus>;
  getRemoteStatus(): Promise<RemoteHostStatus>;
  requestRemotePairingCode(): Promise<RemoteHostStatus>;
  startRemoteAccountLogin(provider: RelayAccountProvider): Promise<PublicAppSettings>;
  disconnectRemoteAccount(): Promise<PublicAppSettings>;
  setSlackListen(opts: { enabled: boolean }): Promise<SlackListenStatus>;
  /** Live caffeinate: chat hold and/or Settings (agents running / Slack Listen). */
  getCaffeinateHold(): Promise<CaffeinateHoldState & { appCaffeinated: boolean }>;
  /** Fired when any caffeinate source starts or stops. */
  onCaffeinateHoldChanged(
    listener: (state: CaffeinateHoldState & { appCaffeinated: boolean }) => void,
  ): () => void;
  /**
   * Unified issues for Create-from / Link issue (Linear, AbleTime MCP, or
   * GitHub Issues, based on Account preference with GitHub fallback).
   */
  listIssues(repoPath: string, opts?: ListIssuesOptions): Promise<ListIssuesResult>;
  /** Home Kanban snapshot. `needsYouReviewPrs` is the phone review list. Pass refresh to hit remotes again. */
  loadHomeBoard(opts?: { refresh?: boolean }): Promise<HomeBoardLoaded>;
  needsYouReviewPrs(opts?: { refresh?: boolean }): Promise<NeedsYouReviewSnapshot>;
  addBoardItem(input: AddBoardPinInput): Promise<BoardPin>;
  removeBoardItem(id: string): Promise<boolean>;
  listBranches(repoPath: string, opts?: { unmergedOnly?: boolean }): Promise<BranchInfo[]>;
  /** Check out `branchName` in this thread's worktree. */
  switchThreadBranch(threadRef: string, branchName: string): Promise<Thread>;
  listPrs(repoPath: string): Promise<PrInfo[]>;
  /** @deprecated Prefer listIssues — agent Linear MCP. */
  listLinearIssues(agent: AgentKind, repoPath: string): Promise<IssueInfo[]>;
  resolveRepoRoot(cwd: string): Promise<string>;
  getThreads(includeArchived?: boolean): Promise<Thread[]>;
  getThread(idOrRef: string): Promise<Thread | null>;
  /**
   * One record in the same slim shape as `getThreads` (list-row messages,
   * no attachments). For list bookkeeping — e.g. a thread that left the live
   * list on a live-only refresh — never for the open chat.
   */
  getThreadSlim(idOrRef: string): Promise<Thread | null>;
  /** Hover card fields only (latest reply, last activity) — never a transcript. */
  getChatPreview(idOrRef: string): Promise<import('../threads/chat-preview.js').ChatPreviewFields | null>;
  /** Needs you card: worktree path of the latest turn's last tool image, never bytes. `missing` when deleted. */
  getChatTurnImage(idOrRef: string): Promise<{ path: string; missing?: boolean } | null>;
  getRuntime(): Promise<OrchestratorRuntime>;
  setMaxConcurrent(n: number): Promise<void>;
  createThread(input: CreateThreadInput): Promise<Thread>;
  createChatTab(input: CreateChatTabInput): Promise<Thread>;
  forkChatTab(input: ForkChatTabInput): Promise<Thread>;
  forkThreadWorktree(input: ForkThreadWorktreeInput): Promise<Thread>;
  renameThread(threadRef: string, title: string): Promise<Thread>;
  dismissAskUser(threadRef: string, signature: string): Promise<Thread>;
  setWorkspaceTags(threadRef: string, tags: string[]): Promise<Thread>;
  setWakeOnGithubEdges(threadRef: string, enabled: boolean): Promise<Thread>;
  setAttachments(threadRef: string, attachments: ThreadAttachment[]): Promise<Thread>;
  /**
   * Stage dropped/picked files into composer attachments. External files are
   * copied into `.context/attachments/` in the thread worktree.
   */
  attachComposerFiles(
    threadRef: string,
    opts: {
      absolutePaths?: string[];
      relativePaths?: string[];
      /** When Electron hides File.path, renderer sends file bytes instead. */
      buffers?: Array<{ name: string; dataBase64: string }>;
    },
  ): Promise<ThreadAttachment[]>;
  /**
   * Resolve an absolute filesystem path for a File from a drag/drop or picker.
   * Uses Electron `webUtils.getPathForFile` (File.path is unavailable under contextIsolation).
   */
  getPathForFile(file: File): string;
  listWorktreeChats(threadRef: string): Promise<Thread[]>;
  listWorkspaces(): Promise<Workspace[]>;
  addWorkspace(repoPath: string): Promise<Workspace>;
  removeWorkspace(repoPath: string): Promise<void>;
  adopt(input: AdoptInput): Promise<Thread>;
  listConductor(): Promise<ConductorWorkspace[]>;
  adoptFromConductor(workspaceId: string): Promise<Thread>;
  /** The person's own message (composer, Needs you, git buttons): records draft answers and merge requests. */
  sendToThread(threadRef: string, prompt: string): Promise<Thread>;
  /** A message an embedded MCP App sends into the chat. Never counts as the person (records nothing). */
  sendMcpAppMessage(threadRef: string, prompt: string): Promise<Thread>;
  answerToolPermission(id: string, decision: 'allow' | 'deny' | 'allow_session'): Promise<boolean>;
  /** Edit the text of a not-yet-started queued message. */
  editQueuedMessage(threadRef: string, index: number, text: string): Promise<Thread>;
  /** Remove a not-yet-started queued message. */
  removeQueuedMessage(threadRef: string, index: number): Promise<Thread>;
  /** Promote a queued message to run next, interrupting the in-flight turn (if any). */
  sendQueuedMessageNow(threadRef: string, index: number): Promise<Thread>;
  setAutonomy(threadRef: string, autonomy: Autonomy): Promise<Thread>;
  setThreadOptions(threadRef: string, patch: ThreadOptionsPatch): Promise<Thread>;
  /** Open a Review chat tab on a worktree thread (merge-readiness). */
  requestReview(threadRef: string): Promise<Thread>;
  fanOut(threadRefs: string[], prompt: string): Promise<Thread[]>;
  startOrchestration(opts: {
    goal: string;
    agent: AgentKind;
    /** Omit for Global workspace (home-less). */
    repoPath?: string;
    autonomy?: Autonomy;
    model?: string | null;
    effort?: ThinkingEffort;
    fast?: boolean;
    planMode?: boolean;
    attachments?: ThreadAttachment[];
    /**
     * Create a top-level Global orchestrator (the sidebar Orchestration +).
     * Without it, a Global goal goes to the Lead.
     */
    newOrchestrator?: boolean;
  }): Promise<Thread>;
  listSchedules(): Promise<ScheduledTask[]>;
  createSchedule(input: Omit<CreateScheduledTaskInput, 'createdBy'>): Promise<ScheduledTask>;
  updateSchedule(id: string, patch: UpdateScheduledTaskPatch): Promise<ScheduledTask>;
  deleteSchedule(id: string): Promise<void>;
  runSchedule(id: string): Promise<ScheduledTask>;
  onSchedulesChanged(listener: () => void): () => void;
  createGlobalChat(opts: {
    title?: string;
    agent?: AgentKind;
    autonomy?: Autonomy;
    model?: string | null;
    effort?: ThinkingEffort;
    fast?: boolean;
    planMode?: boolean;
    attachments?: ThreadAttachment[];
  }): Promise<Thread>;
  ensureCloudCoordinator(agent: AgentKind): Promise<Thread>;
  /** The lead agent: its live chat id (null until created), role, memory, and Undo state. */
  getLeadAgent(): Promise<LeadAgentInfo>;
  /** Find or create the lead agent's chat. */
  ensureLeadAgent(): Promise<Thread>;
  /** Save the lead's role (trimmed, capped). Returns what was stored. */
  setLeadRole(role: string): Promise<string>;
  /** The person's edit of the lead's memory (whole text, capped). The old text is kept for Undo. */
  setLeadMemory(text: string): Promise<LeadMemoryResult>;
  /** Restore the lead's memory from before its last change. */
  undoLeadMemory(): Promise<LeadAgentInfo>;
  stopThread(threadRef: string): Promise<Thread>;
  getDiff(
    threadRef: string,
    opts?: {
      scope?: DiffScope;
      commitSha?: string | null;
      base?: string;
      includePatches?: boolean;
      includeMeta?: boolean;
      includeUntracked?: boolean;
      path?: string;
    },
  ): Promise<DiffResult>;
  /** Sidebar dirty glyph: numstat vs HEAD + porcelain, not getDiff. */
  getWorktreeDirtyStat(threadRef: string): Promise<WorktreeDirtyStat>;
  /** `git init` in the thread worktree when Changes has no Git repo (Cursor-style). */
  initializeGit(threadRef: string): Promise<void>;
  /** CI checks for the thread's linked PR (`gh pr checks`). `null` = no PR. */
  getPrChecks(threadRef: string): Promise<PrCheckRun[] | null>;
  /** Lightweight PR fields for the sidebar pill (cheap GraphQL). */
  getPrMeta(threadRef: string): Promise<PrMeta | null>;
  /** Source-ticket blockers. Null when there is no ticket or the lookup failed. */
  refreshIssueBlocked(threadRef: string): Promise<string[] | null>;
  /** GitHub PR stack for the thread worktree, or null if not stacked. */
  getPrStack(threadRef: string): Promise<PrStack | null>;
  /** Open worktrees/threads for stack layers (all, or one 1-based position). */
  openPrStackLayers(
    threadRef: string,
    opts?: { layer?: number },
  ): Promise<{ stack: PrStack; threads: Thread[] }>;
  /** Add a branch on top of the thread's stack and open its worktree. */
  addStackLayer(
    threadRef: string,
    branchName: string,
    opts?: { title?: string },
  ): Promise<{ stack: PrStack; thread: Thread }>;
  /** Turn the current thread branch into a stack (optional extra empty layers). */
  initStackFromThread(
    threadRef: string,
    opts?: { additionalBranches?: string[]; base?: string },
  ): Promise<{ stack: PrStack; threads: Thread[] }>;
  /** Create a new stack with one worktree per layer. */
  createPrStack(input: {
    repoPath: string;
    branches: string[];
    base?: string;
    agent: AgentKind;
    autonomy?: Autonomy;
    model?: string | null;
    effort?: ThinkingEffort;
    fast?: boolean;
    planMode?: boolean;
    title?: string;
  }): Promise<{ stack: PrStack; threads: Thread[] }>;
  /** PR description / reviews for the Review tab. */
  getPrDetails(threadRef: string): Promise<PrDetails | null>;
  listSkills(threadRef: string): Promise<
    Array<{
      id: string;
      name: string;
      command: string;
      description: string;
      path: string;
      source: 'workspace' | 'user' | 'cli' | 'bundled';
    }>
  >;
  /**
   * Skills for the new-worktree composer (no thread yet).
   * Empty / invalid `repoPath` still returns user, CLI, and bundled skills.
   */
  listSkillsForRepo(repoPath: string): Promise<
    Array<{
      id: string;
      name: string;
      command: string;
      description: string;
      path: string;
      source: 'workspace' | 'user' | 'cli' | 'bundled';
    }>
  >;
  openInEditor(threadRef: string, editor?: string, relativePath?: string): Promise<void>;
  openWorktree(threadRef: string, target: WorktreeOpenerId): Promise<void>;
  /** Finder / editor apps on this Mac, with native icons when the bundle exists. */
  listWorktreeOpeners(): Promise<WorktreeOpener[]>;
  runDevScript(
    threadRef: string,
    scriptName?: string,
  ): Promise<{ port: number; scriptName: string; ports: number[] }>;
  stopDevScript(threadRef: string, scriptName?: string): Promise<void>;
  listRunScripts(threadRef: string): Promise<
    Array<{
      name: string;
      command: string;
      default?: boolean;
      icon?: string;
    }>
  >;
  getActiveRuns(threadRef: string): Promise<
    Array<{ scriptName: string; port: number; ports: number[]; startedAt: string }>
  >;
  previewLand(threadRef: string): Promise<LandPreview>;
  confirmLand(
    threadRef: string,
    opts?: { draft?: boolean; web?: boolean },
  ): Promise<LandResult>;
  /** Mark the thread's linked draft PR ready for review (`gh pr ready`). */
  markPrReady(
    threadRef: string,
  ): Promise<{ url: string; state: string; isDraft: boolean }>;
  /** Merge the thread's linked PR on GitHub (`gh pr merge`). */
  mergePr(threadRef: string): Promise<{ url: string; state: string }>;
  /** Desktop git buttons: queue the same prompt the Resolve button sends. */
  askGit(
    threadRef: string,
    action:
      | 'commit-push'
      | 'create-draft'
      | 'create-web'
      | 'resolve-conflicts'
      | 'ready-for-review'
      | 'merge',
  ): Promise<Thread>;
  archiveThread(threadRef: string): Promise<Thread>;
  purgeThread(threadRef: string, opts?: { deleteBranch?: boolean }): Promise<void>;
  restoreThread(threadRef: string): Promise<Thread>;
  applyIntoMain(
    threadRef: string,
    opts?: { method?: 'merge' | 'cherry-pick'; targetBranch?: string },
  ): Promise<{ applied: boolean; method: string; targetBranch: string; message: string }>;
  cloneRepo(url: string, name?: string): Promise<{ repoPath: string; workspace: Workspace }>;
  listOrphanWorktrees(repoPath?: string): Promise<Array<{ path: string; repoPath: string; mtimeMs: number }>>;
  cleanupOrphans(opts?: {
    dryRun?: boolean;
    maxCount?: number;
    repoPath?: string;
  }): Promise<{ removed: string[]; kept: string[] }>;
  cleanupHistory(opts?: {
    dryRun?: boolean;
    purgeOlderThanDays?: number;
    force?: boolean;
  }): Promise<{ stripped: string[]; purged: string[] }>;
  bestOfN(opts: {
    prompt: string;
    agents: AgentKind[];
    repoPath: string;
    sourceType?: 'branch' | 'pr' | 'ticket';
    sourceRef?: string;
    title?: string;
  }): Promise<Thread[]>;
  /** Attach into the native agent CLI (opens a PTY session when available). */
  attachThread(threadRef: string): Promise<{ file: string; args: string[]; cwd: string }>;
  /** Embedded terminal (PTY) IPC. */
  terminal: {
    start(
      threadRef: string,
      cols?: number,
      rows?: number,
      pane?: number,
    ): Promise<{ id: string; scrollback?: string }>;
    /** Start a PTY running the native agent attach command. */
    attach(
      threadRef: string,
      cols?: number,
      rows?: number,
    ): Promise<{ id: string; scrollback?: string }>;
    /** Latest buffered output for a live session (replay after remount). */
    snapshot(id: string): Promise<string>;
    write(id: string, data: string): Promise<void>;
    resize(id: string, cols: number, rows: number): Promise<void>;
    kill(id: string): Promise<void>;
    onData(listener: (payload: { id: string; data: string }) => void): () => void;
    onExit(listener: (payload: { id: string; exitCode: number | null }) => void): () => void;
  };
  /** Subscribe to orchestrator events; returns unsubscribe. */
  onEvent(listener: (event: OrchestratorEvent) => void): () => void;
  /** Phone asked the Mac to open a worktree file or reveal a folder. */
  onPhoneOpenFile(listener: (request: { threadId: string; path: string; directory?: boolean; startLine?: number; endLine?: number }) => void): () => void;
  /** Phone asked the Mac to open a chat artifact in the side column. */
  onPhoneOpenArtifact(listener: (request: { threadId: string; title: string; hint?: string }) => void): () => void;
  /** A sideboard://chat/<id> link opened from another app (an MCP App card, a terminal). */
  onOpenChatLink(listener: (chatId: string) => void): () => void;
  /** The chat link that launched the app before the window could take it (once). */
  takeOpenChatLink(): Promise<string | null>;
  /** Subscribe to store directory changes (CLI threads appear live). */
  onThreadsChanged(listener: () => void): () => void;
  getRepoPath(): Promise<string>;
  setRepoPath(path: string): Promise<string>;
  pickRepoPath(): Promise<string | null>;
  /**
   * Native file picker; returns attachments ready for the composer.
   * When `threadRef` is set, files are staged into the worktree (same as drop).
   */
  pickFiles(threadRef?: string | null): Promise<ThreadAttachment[]>;
  /** Prompt macOS for microphone access (dictation). Non-darwin is always true. */
  askMicrophoneAccess(): Promise<boolean>;
  /** Transcribe a held dictation clip (PCM WAV, base64). macOS Speech framework. */
  transcribeDictation(wavBase64: string, locale?: string): Promise<string>;
  /** Start a live macOS Speech session; partials arrive on onLiveDictationTranscript. */
  startLiveDictation(locale?: string): Promise<void>;
  /** Push 16 kHz mono PCM16 (base64) into the live dictation helper. */
  pushLiveDictationAudio(pcm16Base64: string): void;
  /** Close the live dictation FIFO and wait for the last transcript. */
  stopLiveDictation(): Promise<void>;
  onLiveDictationTranscript(
    listener: (payload: { text: string; isFinal: boolean }) => void,
  ): () => void;
  onLiveDictationError(listener: (payload: { message: string }) => void): () => void;
  /** Packaged Sideboard.app vs Dev Electron — Privacy lists different names. */
  getDictationPrivacyHelp(): Promise<{ packaged: boolean }>;
  /** Build composer attachments from absolute paths without a worktree (create modal). */
  attachmentsFromPaths(absolutePaths: string[]): Promise<ThreadAttachment[]>;
  /** Build composer attachments from in-memory file buffers (create modal drop fallback). */
  attachmentsFromBuffers(
    buffers: Array<{ name: string; dataBase64: string }>,
  ): Promise<ThreadAttachment[]>;
  /** Prefer worktree settings; optional main-repo fallback. */
  hasConductorHook(worktreePath: string, repoPath?: string | null): Promise<boolean>;
  getRepoSetupInfo(
    worktreePath: string,
    repoPath?: string | null,
  ): Promise<{
    hasConfig: boolean;
    hasSetupScript: boolean;
    hasSettingsToml: boolean;
    configLabel: string | null;
    prompts?: {
      renameBranch?: string;
      createPr?: string;
      general?: string;
      resolveMergeConflicts?: string;
    };
  }>;
  /** Replay persisted setup output (create races the sidebar mount). */
  getSetupLog(threadRef: string): Promise<SetupLogSnapshot>;
  /** Replay persisted Run-tab stdout/stderr for a named script (default script if omitted). */
  getRunLog(threadRef: string, scriptName?: string): Promise<RunLogSnapshot>;
  runSetup(threadRef: string): Promise<{ exitCode: number | null }>;
  openExternal(url: string): Promise<void>;
  /**
   * Publish HTML for the artifact side-column iframe (custom protocol bypasses
   * renderer CSP so inline scripts can run).
   */
  publishArtifactPreview(id: string, html: string): Promise<{ url: string }>;
  clearArtifactPreview(id: string): Promise<void>;
  /**
   * In-app URL preview via BrowserView (top-level navigation — works for
   * sites that block iframes, e.g. GitHub).
   */
  urlPreview: {
    show(opts: {
      url: string;
      bounds: { x: number; y: number; width: number; height: number };
    }): Promise<void>;
    setBounds(bounds: {
      x: number;
      y: number;
      width: number;
      height: number;
    }): Promise<void>;
    navigate(url: string): Promise<void>;
    reload(): Promise<void>;
    hide(): Promise<void>;
    onNavigated(listener: (payload: { url: string }) => void): () => void;
  };
  /** Main-process tsserver for real import/type diagnostics in the file UI. */
  tsserver: {
    start(worktreePath?: string): Promise<{ success: boolean; error?: string }>;
    stop(): Promise<{ success: boolean; error?: string }>;
    isRunning(): Promise<boolean>;
    openFile(absPath: string, content?: string): Promise<{ success: boolean; error?: string }>;
    closeFile(absPath: string): Promise<{ success: boolean; error?: string }>;
    updateFile(absPath: string, content: string): Promise<{ success: boolean; error?: string }>;
    diagnostics(absPath: string): Promise<{
      success: boolean;
      error?: string;
      semanticSeq?: number;
      syntacticSeq?: number;
    }>;
    onMessage(listener: (message: unknown) => void): () => void;
  };
}
