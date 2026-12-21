import type { ChatFollowUp } from '../threads/chat-follow-ups.js';
import type { ThinkingEffort } from './thinking-effort.js';
import type { AcpHarnessId } from './acp-harness-id.js';
import type { PrAlertFields, PrHeadMeta } from './pr-alert.js';
export { ACP_HARNESS_ID_VALUES, isAcpHarnessId, type AcpHarnessId } from './acp-harness-id.js';

export type AgentKind = 'claude' | 'codex' | 'opencode' | 'brightsy' | 'cursor' | 'acp';

export type SourceType = 'branch' | 'pr' | 'ticket' | 'orchestration' | 'adopt';

export type ThreadStatus =
  | 'idle'
  | 'queued'
  | 'running'
  | 'stopped'
  | 'error'
  | 'broken'
  | 'archived';

export type Autonomy = 'default' | 'full';

/** Structured agent turn content (thinking / tools / text). */
export type MessagePart =
  | { type: 'text'; text: string; parentId?: string; startedAt?: number; updatedAt?: number }
  | { type: 'thinking'; text: string; parentId?: string; startedAt?: number; updatedAt?: number }
  | {
      type: 'tool';
      id: string;
      name: string;
      input?: Record<string, unknown>;
      /** Short human label (e.g. "Fetch latest from origin"). */
      description?: string;
      /** Command / path shown in the monospace pill. */
      detail?: string;
      result?: string;
      status: 'running' | 'done' | 'error';
      filePath?: string;
      additions?: number;
      deletions?: number;
      /**
       * When set, this part belongs inside a parent tool (Cursor Task / Agent
       * subagent stream). Omitted on top-level parts.
       */
      parentId?: string;
      startedAt?: number;
      updatedAt?: number;
    };

/** Token usage for a single agent turn, aggregated across the turn's API calls. */
export interface TokenUsage {
  /** Uncached prompt tokens. Adapters must subtract provider cache hits first. */
  inputTokens: number;
  outputTokens: number;
  /** Cache hits, not included in `inputTokens` (Claude-shaped). */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Last-request occupancy (input + cache); billed totals sum every tool round. */
  lastRequestTokens?: number;
  /** USD for this turn (not Claude session total). */
  costUsd?: number;
  /** Claude `total_cost_usd` session total; not additive. */
  sessionCostUsd?: number;
}

export interface ThreadMessage {
  role: 'user' | 'agent' | 'summary';
  text: string;
  /** Structured parts for expandable tool/thinking UI. Optional for older threads. */
  parts?: MessagePart[];
  /** Agent turn duration in milliseconds (from turn start to message persist). */
  durationMs?: number;
  /** Token usage for this turn, when the agent CLI reports it. */
  usage?: TokenUsage;
  /**
   * Snapshot of composer attachments sent with this user turn (chips stay visible
   * in chat history after pending thread.attachments are cleared).
   */
  attachments?: ThreadAttachment[];
  /** Host-queued keep-alive (job still running / crash recover). Shown as a system note — not a user bubble. */
  origin?: 'continue';
  ts: string;
}

/** Composer / turn attachment (e.g. forked chat transcript). */
export interface ThreadAttachment {
  id: string;
  name: string;
  kind: 'transcript' | 'file' | 'issue' | 'workspace' | 'diff-comment' | 'code-ref';
  content: string;
  /** Worktree-relative path when this attachment is a real file that can be opened in a tab. */
  path?: string;
  /** data: URL thumbnail for image attachments (composer + sent user messages). */
  previewDataUrl?: string;
}

/** Persisted chat record (product word: chat). One conversation tab. */
export interface Thread extends PrAlertFields {
  id: string;
  title: string;
  sourceType: SourceType;
  sourceRef: string;
  branchName: string;
  worktreePath: string;
  repoPath: string;
  agent: AgentKind;
  /** Which ACP harness (Gemini, Copilot, or Antigravity CLI) when `agent` is `acp`. */
  acpHarness?: AcpHarnessId | null;
  /** Agent model alias (e.g. sonnet, opus). null = Auto / CLI default. */
  model: string | null;
  /**
   * Thinking / reasoning effort (Claude: `--effort`, Cursor: `effort` param).
   * Independent of {@link Thread.fast}.
   */
  effort: ThinkingEffort;
  /**
   * Prefer a faster model variant when the agent supports it (Cursor: `fast` param).
   * Independent of {@link Thread.effort}.
   */
  fast: boolean;
  /** Plan-only turns — analyze and plan without editing files (Conductor-style). */
  planMode: boolean;
  /**
   * After a Codex plugin/App MCP kills `codex exec` (AuthRequired / invalid
   * transport), later turns isolate Apps/plugins so the same fatal error
   * cannot loop. Worktree first tries with plugins on.
   */
  isolateCodexPlugins?: boolean;
  sessionId: string | null;
  /** Pinned Claude/Codex account. `null` = system default. Omitted until the first spawn pins it. */
  accountId?: string | null;
  autonomy: Autonomy;
  /** MCP servers this chat may call without another prompt (`gmail` in `mcp__gmail__search`). */
  approvedMcpServers?: string[];
  sourceIsFork: boolean;
  status: ThreadStatus; agentBlock?: import('./agent-block.js').AgentBlock | null; dismissedQuestionSignature?: string | null;
  queue: string[];
  parentThreadId: string | null;
  /** Port of the default/primary run script (legacy + sidebar). */
  devPort: number | null;
  /** Named run scripts currently tracked for this thread. */
  activeRuns?: ActiveRun[];
  /** MCP/CLI run script or steer for the desktop host to apply in-process. */
  runScriptRequest?: RunScriptRequest | null;
  steerRequest?: SteerRequest | null;
  prUrl: string | null;
  /** Cached PR title for Conductor-style sidebar labels (PR title > branch). */
  prTitle: string | null;
  /** Cached PR state (`OPEN` | `MERGED` | `CLOSED`) for sidebar styling and auto-archive. */
  prState: string | null;
  /** Cached draft flag. Open + draft → Home Draft; open + not draft → Review. */
  prIsDraft?: boolean;
  /** Cached PR author login, compared to `gh` viewer for Mine vs Reviewing. */
  prAuthorLogin?: string | null;
  /** Cached human reviewer logins. Counts as Reviewing when the author is unknown. */
  prReviewerLogins?: string[];
  /** Cached GitHub reviewDecision (APPROVED, CHANGES_REQUESTED, or REVIEW_REQUIRED). */
  prReviewDecision?: string | null;
  /** Cached GitHub `mergeable` (`MERGEABLE` / `CONFLICTING` / `UNKNOWN`). */
  prMergeable?: string | null;
  /** Cached GitHub `mergeStateStatus` (`CLEAN` / `DIRTY` / `BLOCKED` / `UNSTABLE` / …). */
  prMergeStateStatus?: string | null;
  /** Cached GitHub merge-queue flag from the last `getPrMeta`. */
  prIsInMergeQueue?: boolean;
  /** Cached GitHub label names (workflow tags like `eng-review`) for sidebar and board badges. */
  prLabels?: string[];
  /** True when `gh pr checks` reported a failing CI run. */
  prChecksFailed?: boolean;
  /** This checkout opts in to CI / review-request wakes. Off until set. */
  wakeOnGithubEdges?: boolean;
  /** CI or time follow-ups on this chat. A running turn is not interrupted. Cap 10. */
  followUps?: ChatFollowUp[];
  /** Source-ticket blockers. Empty if none; absent until looked up. Not an agent block. */
  issueBlockedBy?: string[];
  /**
   * When true, skip auto-archive if the PR is already MERGED (set on restore
   * so unarchiving a merged workspace does not immediately re-archive).
   * Cleared when `prState` becomes a non-merged open state again.
   */
  skipAutoArchiveOnMerge?: boolean;
  /**
   * Work in the registered project folder on the default branch (no `thread/*`
   * worktree). Land is commit+push to that branch, not a PR. Archive/purge
   * must not delete the project folder.
   */
  cowboy?: boolean;
  /**
   * Stable id for a GitHub PR stack this thread belongs to (shared across layer worktrees).
   * Null when not part of a stack.
   */
  stackId: string | null;
  /** 1-based layer position in the stack (bottom = 1), when {@link stackId} is set. */
  stackLayer: number | null;
  /** When true, `title` is a manual override and is not overwritten by branch/PR sync. */
  userSetTitle: boolean;
  /** Short labels shared by every chat on this workspace. */
  tags?: string[];
  createdAt: string;
  updatedAt: string;
  /** When this chat was archived. History age uses this, not later row updates. */
  archivedAt?: string;
  ephemeralAutomationId?: string;
  messages: ThreadMessage[];
  /** Prose-only turns dropped by auto-compact (user text + agent answers). Chat search /
   * “show earlier” read this; seed, occupancy, and session resume use {@link messages} only. */
  compactedMessages?: ThreadMessage[];
  /** Only on the list-row copy (`slimThreadForUiList`): `messages` is a preview. Never stored. */
  listPreview?: true;
  /** Pending composer attachments (forked transcripts, etc.). */
  attachments: ThreadAttachment[];
  /**
   * Composer attachments consumed on send, waiting for the next user turn.
   * Keeps the chip tray empty after submit while `runTurn` still has the files.
   */
  pendingTurnAttachments?: ThreadAttachment[];
  /**
   * Files parked with each queued prompt (same length as `queue`).
   * Remove / reorder / Send now must move these with the text so a later
   * turn does not inherit images from a discarded follow-up.
   */
  queueAttachments?: ThreadAttachment[][]; queuedWake?: import('./queued-wake.js').QueuedWake | null; // child → parent news folded into one `queue` item (orchestrator/queued-wake.ts)
  lastError?: string | null;
  stop?: { kind: 'stop' | 'crash'; reason: string; at: string } | null; // why it stopped: Stop / stop_chat / archive, or crash cleanup. Cleared on the next status.
  /** Live agent pid, and its `ps` lstart so Stop skips a recycled pid. */
  agentPid?: number | null;
  agentPidStartedAt?: string | null;
  /** When set, host auto-retries this chat after a provider session/usage quota reset (ISO timestamp). */
  quotaResumeAt?: string | null;
  /** Chat this one was auto-continued from after a quota limit (stops agent-switch cascades). */
  quotaContinuedFromId?: string | null;
  /** Continuations created from this chat, oldest first — wakes follow these, not a store scan. */
  quotaContinuationIds?: string[];
  /** `create_orchestrator` chats: `parentThreadId` is who it reports to (a fork has a parent, not this). */
  subOrchestrator?: boolean;
  /** Review chats: the orchestrator whose `request_review` opened it; it hears this chat's turns (`reportTargetOf`), the owner keeps the checkout. */
  reviewRequestedBy?: string | null;
  externalHost?: import('./external-host.js').ExternalOrchestratorHost | null;
  /** Orchestrators: notes from note_orchestrator ride its next turn reminder, never start one (orchestrator/peer-notes.ts). */
  peerNotes?: import('./peer-note.js').PeerNote[];
  mcpAppModelContext?: string | null;
  /** The automatic check of this workspace's PR against its brief's Done-when (review/completion-check.ts). Same record on every chat in the checkout. */
  completionCheck?: CompletionCheck | null;
}

/**
 * `checking`: a check is running. `met`: the PR does what the brief says done means.
 * `sent_back`: not met, and the misses went to the worker as a turn. `limit`: not met
 * after the last send-back, left for the person. `error`: the check could not run.
 */
export type CompletionCheckStatus = 'checking' | 'met' | 'sent_back' | 'limit' | 'error';

/** One PR's completion check against `.context/brief.md`. */
export interface CompletionCheck {
  prUrl: string;
  /** The chat the misses go back to. */
  workerThreadId: string;
  status: CompletionCheckStatus;
  /** What the last verdict found missing. Empty when met. */
  misses: string[];
  /** Checks that returned a verdict. */
  attempts: number;
  /** Turns sent back to the worker for this PR. */
  sendBacks: number;
  /** Most send-backs this PR gets (COMPLETION_SEND_BACK_LIMIT when it was checked). */
  sendBackLimit: number;
  /** Agent label that ran the check (`Codex`). */
  checker?: string | null;
  /** What the check judged against: the brief's Done-when, or its goal when it has none. */
  criteria?: 'done-when' | 'goal' | null;
  error?: string | null;
  /** When the current status was set (ISO). */
  at: string;
  /** When the last send-back went to the worker (ISO). Its next finished turn re-checks. */
  sentAt?: string | null;
}

export interface CreateChatTabInput {
  /** Existing thread in the worktree to clone workspace metadata from. */
  fromThreadId: string;
  agent?: AgentKind;
  acpHarness?: AcpHarnessId | null;
  model?: string | null;
  autonomy?: Autonomy;
  /** Thinking effort; omit to inherit from source thread. */
  effort?: ThinkingEffort;
  /** Prefer faster model variant; omit to inherit from source thread. */
  fast?: boolean;
  title?: string;
  attachments?: ThreadAttachment[];
  /** Pin a managed Claude/Codex account (`null` = system default). */
  accountId?: string | null;
}

export interface ForkChatTabInput {
  threadId: string;
  /** Inclusive message index to fork through; default = all messages. */
  throughIndex?: number;
  agent?: AgentKind;
  acpHarness?: AcpHarnessId | null;
  /** Model for the forked chat; omit to inherit or Auto when agent changes. */
  model?: string | null;
  title?: string;
}

/** Fork a thread into a new git worktree (new branch + worktree dir). */
export interface ForkThreadWorktreeInput {
  threadId: string;
  /** Inclusive message index to seed transcript through; default = all messages. */
  throughIndex?: number;
  agent?: AgentKind;
  acpHarness?: AcpHarnessId | null;
  /** Model for the forked chat; omit to inherit or Auto when agent changes. */
  model?: string | null;
  title?: string;
}

export interface ThreadOptionsPatch {
  agent?: AgentKind;
  acpHarness?: AcpHarnessId | null;
  model?: string | null;
  effort?: ThinkingEffort;
  fast?: boolean;
  planMode?: boolean;
  autonomy?: Autonomy;
}

export interface AgentStatus {
  agent: AgentKind;
  /** Which ACP CLI this detect row is. `agent` stays `acp`. */
  acpHarness?: AcpHarnessId;
  label?: string;
  installed: boolean;
  authenticated: boolean;
  linearMcp: boolean;
  warnings: string[];
  reason?: string;
}

export interface BranchInfo {
  name: string;
  remote: boolean;
  current: boolean;
}

export interface PrInfo {
  number: number;
  title: string;
  headRefName: string;
  url: string;
  isCrossRepository: boolean;
  /** Present when listed via `gh pr list --json author`. */
  author?: { login: string } | null;
  /** Present when `gh pr view --json isDraft` is requested. */
  isDraft?: boolean;
  /** Present when `gh pr view --json state` is requested. */
  state?: string;
  /** GitHub label names when listed via `gh pr list --json labels`. */
  labels?: string[];
  /** Requested reviewer logins / team slugs (humans and bots). */
  reviewRequests?: string[];
  /** Individual user reviewers only (bots and teams omitted). */
  reviewers?: string[];
  /** Team / group review requests (e.g. `engineering-team`) — not a claim. */
  teams?: string[];
  /** GraphQL `reviewDecision` when requested (`APPROVED`, `CHANGES_REQUESTED`, …). */
  reviewDecision?: string | null;
  /** Assignee logins when listed via `gh pr list --json assignees`. */
  assignees?: string[];
  /** Ticket ids parsed from the title (`ENG-12`, `#44`) when the PR is for assigned work. */
  tickets?: string[];
}

/** One CI check from `gh pr checks --json`, or a synthetic merge/review gate. */
export interface PrCheckRun {
  name: string;
  state: string;
  bucket: 'pass' | 'fail' | 'pending' | 'skipping' | 'cancel' | string;
  startedAt: string | null;
  completedAt: string | null;
  link: string | null;
  description: string | null;
  workflow: string | null;
  /**
   * Origin of the row. Omitted / `ci` = GitHub Actions / check suite.
   * `mergeability` / `review` are Sideboard synthetics (conflicts, behind, review).
   */
  kind?: 'ci' | 'mergeability' | 'review';
}

export interface PrActor {
  login: string;
  name?: string | null;
}

export interface PrCommitInfo {
  oid: string;
  messageHeadline: string;
  committedDate: string;
  authors: PrActor[];
}

export interface PrCommentInfo {
  author: PrActor;
  body: string;
  createdAt: string;
}

export interface PrReviewInfo {
  author: PrActor;
  state: string;
  body: string;
  submittedAt: string | null;
}

/** Rich PR payload for Sideboard Review tab (`gh pr view --json`). */
export interface PrDetails {
  number: number;
  title: string;
  body: string;
  url: string;
  state: string;
  isDraft: boolean;
  reviewDecision: string | null;
  author: PrActor;
  /** When the PR was opened (`gh pr view --json createdAt`). */
  createdAt?: string | null;
  baseRefName: string;
  headRefName: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  commits: PrCommitInfo[];
  comments: PrCommentInfo[];
  reviews: PrReviewInfo[];
  /** Assignee logins (`gh pr view --json assignees`). */
  assignees: string[];
  /** Label names (`gh pr view --json labels`). */
  labels: string[];
  /** Requested reviewer logins / team slugs (humans and bots). */
  reviewRequests: string[];
  /** Individual user reviewers only (bots and teams omitted). */
  reviewers: string[];
  /** Team / group review requests (e.g. `engineering-team`). */
  teams: string[];
  /** Prefer `getPrChecks` — kept for callers; often empty to avoid nested GraphQL. */
  checks: PrCheckRun[];
}

/** PR lifecycle + mergeability for the sidebar pill (cheap GraphQL + local merge-tree). */
export interface PrMeta extends PrHeadMeta {
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  reviewDecision: string | null;
  baseRefName: string;
  headRefName: string;
  /** True when the PR is sitting in a GitHub merge queue. */
  isInMergeQueue: boolean;
  /** GitHub `mergeable` (MERGEABLE / CONFLICTING / UNKNOWN). */
  mergeable: string | null;
  /** GitHub `mergeStateStatus` (CLEAN / DIRTY / BEHIND / BLOCKED / …). */
  mergeStateStatus: string | null;
  /** GitHub author login when fetched with `--json author`. */
  authorLogin?: string | null;
  /** Human requested-reviewer logins (bots and team slugs omitted). */
  reviewerLogins?: string[];
  /** GitHub label names when fetched with `--json labels`. */
  labels?: string[];
}

/** One layer in a GitHub PR stack (bottom = position 1). */
export interface PrStackLayer {
  /** 1-based index from trunk (bottom = 1). */
  position: number;
  branchName: string;
  /** Tip SHA when known from `gh stack view`. */
  headSha?: string;
  /** Parent tip SHA last recorded by gh-stack (may lag). */
  baseSha?: string;
  isCurrent: boolean;
  isMerged: boolean;
  isQueued: boolean;
  needsRebase: boolean;
  prNumber: number | null;
  prUrl: string | null;
  /** OPEN | MERGED | QUEUED when a PR exists. */
  prState: string | null;
  title?: string;
}

/** GitHub stacked PRs for a worktree / branch. */
export interface PrStack {
  /** GitHub stack number when known. */
  stackNumber: number | null;
  trunk: string;
  currentBranch: string;
  /** Bottom → top. */
  layers: PrStackLayer[];
  /** Current layer index in `layers` (0-based), or -1. */
  currentIndex: number;
  /** True when every open layer below+including current looks mergeable. */
  readyToMerge: boolean;
  blockedReason: string | null;
}

export interface IssueCycleInfo {
  id?: string;
  name: string;
  number?: number;
  isActive: boolean;
}

export interface IssueInfo {
  id: string;
  identifier: string;
  title: string;
  url: string;
  labels: string[];
  /** When set, which tracker produced this issue. */
  provider?: 'linear' | 'github' | 'abletime';
  /** Display name / login of the primary assignee. */
  assignee?: string;
  /** Logins or display names (GitHub assignees; Linear is usually one). */
  assignees?: string[];
  /** Linear cycle (sprint). Absent on GitHub / unscheduled issues. */
  cycle?: IssueCycleInfo | null;
  teamKey?: string;
  projects?: Array<{ id?: string; name?: string }>;
  createdAt?: string;
  updatedAt?: string;
}

/** Comment on a listed ticket (inbox / updatedSince). Body is already preview-truncated. */
export interface IssueActivityComment {
  identifier: string;
  title?: string;
  author?: string;
  createdAt?: string;
  body: string;
  url?: string;
}

export interface DiffFile {
  path: string;
  /** Git name-status letter (M/A/D/R/…). */
  status: string;
  patch: string;
  /** From `git diff --numstat` when available. */
  additions?: number;
  deletions?: number;
}

/** Cursor-style Changes panel filters. */
export type DiffScope =
  | 'last_turn'
  | 'uncommitted'
  | 'staged'
  | 'unstaged'
  | 'commits';

export interface DiffScopeStat {
  files: number;
  additions: number;
  deletions: number;
}

/** Sidebar/board dirty glyph — `numstat HEAD` counts + porcelain dirt. Not a Changes payload. */
export interface WorktreeDirtyStat {
  additions: number;
  deletions: number;
  dirty: boolean;
}

/** One commit on the branch (for the Changes → Commits submenu). */
export interface DiffCommit {
  sha: string;
  shortSha: string;
  subject: string;
  relativeTime: string;
}

export interface DiffResult {
  /** Active filter for this result. */
  scope: DiffScope;
  /** When scope is commits and a single commit is selected. */
  commitSha?: string | null;
  base: string;
  files: DiffFile[];
  stat: string;
  dirty: boolean;
  /** Commits on HEAD not yet on the remote tracking branch (0 if none/unknown). */
  unpushed: number;
  /** Counts for each filter option (for the Changes dropdown). */
  scopeStats: Record<DiffScope, DiffScopeStat>;
  /** True when a last-agent-turn baseline is available. */
  hasLastTurnBase: boolean;
  /** Recent commits on the branch (vs merge-base), for the Commits flyout. */
  commits: DiffCommit[];
  /** Resolved merge-base SHA when comparing the branch to the default. */
  mergeBase?: string | null;
}

export interface LandPreview {
  branch: string;
  target: string;
  diffStat: string;
  dirty: boolean;
  blocked: boolean;
  blockReason?: string;
  isFork: boolean;
  /** Direct push to the default branch (no PR). */
  cowboy?: boolean;
}

export interface LandResult {
  prUrl: string | null;
  pushed: boolean;
  committed: boolean;
}

export type AgentEvent =
  | { type: 'stdout'; data: string; parentId?: string }
  | { type: 'stderr'; data: string }
  | { type: 'session_id'; data: string }
  | {
      type: 'thinking';
      data: string;
      parentId?: string;
      /** Replace the last thinking part with this parent (status pulses, not token deltas). */
      replace?: boolean;
    }
  | {
      type: 'tool_use';
      id: string;
      name: string;
      input?: Record<string, unknown>;
      /** Cursor Task / Agent nested stream — inner events set this to the parent call id. */
      parentId?: string;
    }
  | {
      type: 'tool_result';
      id: string;
      content?: string;
      isError?: boolean;
      parentId?: string;
      /**
       * Update `result` without finishing the tool (live command tail).
       * Codex `command_execution.aggregated_output` while in progress.
       */
      partial?: boolean;
    }
  | {
      type: 'usage';
      data: TokenUsage;
      /** `request` = one API call; `turn` = billed total for the whole agent turn. */
      scope?: 'request' | 'turn';
      /** Repeated assistant snapshot; spawn replaces the earlier usage. */
      messageId?: string;
    }
  | { type: 'exit'; data: number | null };

export type OrchestratorEvent =
  | { type: 'turn_started'; threadId: string; prompt: string }
  | { type: 'turn_output'; threadId: string; event: AgentEvent }
  | { type: 'turn_finished'; threadId: string; exitCode: number | null; routineStop?: boolean }
  | { type: 'status_changed'; threadId: string; status: ThreadStatus }
  | { type: 'queue_changed'; threadId: string; queue: string[] }
  | { type: 'context_compacted';
      threadId: string;
      olderCount: number;
      method: 'claude' | 'extractive';
    }
  | {
      type: 'quota_failover';
      threadId: string;
      action: 'switch_account' | 'switch_agent' | 'wait_reset';
      message: string;
      /** New orchestration chat when action is switch_agent. */
      toThreadId?: string;
      /** When action is wait_reset — ISO resume time. */
      resumeAt?: string;
    }
  | { type: 'dev_server_started'; threadId: string; port: number; scriptName?: string }
  | { type: 'dev_server_stopped'; threadId: string; scriptName?: string }
  | {
      type: 'run_output';
      threadId: string;
      scriptName: string;
      /** One line, or several `\n`-joined lines coalesced within one tick. */
      line: string;
    }
  | { type: 'setup_started'; threadId: string }
  /** `line` may be a `\n`-joined chunk — consumers append with `\n`. */
  | { type: 'setup_output'; threadId: string; line: string }
  | { type: 'setup_finished'; threadId: string; exitCode: number | null }
  | {
      type: 'orphan_worktrees';
      orphans: Array<{ path: string; repoPath: string }>;
    }
  | { type: 'error'; threadId: string; message: string };

/** Active named run script (in-memory + mirrored on thread for UI). */
export interface ActiveRun {
  scriptName: string;
  port: number;
  ports: number[];
  startedAt: string;
  /** Detached shell pid. Survives Electron restart so reap can kill the tree. */
  pid?: number;
}

/** MCP/CLI → desktop run-script request. Host claims, runs, then fulfills. */
export interface RunScriptRequest {
  op: 'start' | 'stop';
  scriptName?: string | null;
  requestId: string;
  requestedAt: string;
  claimedAt?: string | null;
  fulfilledAt?: string | null;
  error?: string | null;
}

/** Unapplied orchestrator steer. Desktop interrupts the live turn and starts it. */
export interface SteerRequest {
  requestId: string;
  requestedAt: string;
  claimedAt?: string | null; wakeId?: string; // wakeId: from older builds, bound to one queued wake (`QueuedWake.id`); it lapses once that wake leaves the front
}

/** True when desktop should first-claim this persisted request. */
export function isUnclaimedRunScriptRequest(
  req: RunScriptRequest | null | undefined,
): boolean {
  return Boolean(req && !req.claimedAt && !req.fulfilledAt && !req.error);
}

/**
 * True when desktop should `startDev`/`stopDev` this request — including a
 * claimed-but-unfulfilled row left behind after Electron restarted.
 */
export function isAdoptableRunScriptRequest(
  req: RunScriptRequest | null | undefined,
): boolean {
  return Boolean(req && !req.fulfilledAt && !req.error);
}

/** Live snapshot for the global orchestrator board. */
export interface OrchestratorRuntime {
  running: number;
  maxConcurrent: number;
  queued: number;
  idle: number;
  error: number;
  stopped: number;
  broken: number;
  totalActive: number;
}

export interface CreateThreadInput {
  sourceType: Exclude<SourceType, 'orchestration'>;
  sourceRef: string;
  agent: AgentKind;
  /** Which ACP harness (Gemini, Copilot, or Antigravity CLI) when `agent` is `acp`. */
  acpHarness?: AcpHarnessId | null;
  repoPath: string;
  autonomy?: Autonomy;
  /** Claude model id, or Brightsy `agent:` / `model:` target encoding. */
  model?: string | null;
  effort?: ThinkingEffort;
  fast?: boolean;
  planMode?: boolean;
  /** Attachments available to the first prompt (and subsequent turns). */
  attachments?: ThreadAttachment[];
  title?: string;
  parentThreadId?: string | null;
  /**
   * Optional first prompt — queued after the thread is created (Conductor-style).
   * Ticket creates with no prompt (and no orchestration parent) imply “Resolve this issue.”
   */
  prompt?: string;
  /**
   * Use the project checkout on the default branch (no isolated worktree).
   * Pushes go to that branch; archive does not remove the folder.
   */
  cowboy?: boolean;
  /** When false, always create a new worktree. Default true reuses a live ticket, PR, or named branch. */
  reuseExisting?: boolean;
  /** Workspace labels. Added when this checkout already exists. */
  tags?: string[];
}

export interface AdoptInput {
  worktreePath: string;
  agent: AgentKind;
  acpHarness?: AcpHarnessId | null;
  title?: string;
  sessionId?: string | null;
  messages?: ThreadMessage[];
  sourceRef?: string;
}

export interface ConductorWorkspace {
  id: string;
  workspacePath: string;
  branch: string;
  workspaceName: string;
  prTitle: string | null;
  prDescription: string | null;
  intendedTargetBranch: string | null;
  notes: string | null;
  claudeSessionId: string | null;
  agentType: AgentKind | null;
  messageCount: number;
}
