export * from './types/thread.js';
export * from './types/completion-check.js';
export type { PeerNote } from './types/peer-note.js';
export type { ExternalOrchestratorHost } from './types/external-host.js';
export type { AgentBlock, AgentBlockSource, AgentDecision, AgentDecisionField, AgentPermissionPrompt } from './types/agent-block.js';
export { answerToolPermission } from './agents/tool-permission.js';
export * from './types/thinking-effort.js';
export * from './store/paths.js';
export * from './store/app-settings.js';
export * from './util/artifact-theme.js';
export { applySavedEnvironment, applySharedAppEnvironment, threadChildEnv } from './store/env-scope.js';
export { saveEnvironmentPatch } from './store/env-vars.js';
export * from './integrations/mcp-servers.js';
export * from './settings-exports.js';
export * from './store/read-aloud-settings.js';
export * from './store/device-identity.js';
export * from './store/managed-accounts.js';
export * from './store/agent-done-sound.js';
export {
  getCaffeinateHold,
  setCaffeinateHold,
  releaseCaffeinateHoldForThread,
  isThreadCaffeinated,
  caffeinateHoldPath,
} from './store/caffeinate-hold.js';
export type { CaffeinateHoldState } from './store/caffeinate-hold.js';
export {
  setVaultMasterKey,
  persistVaultKeyInKeychain,
  createVaultKeyInKeychain,
  lookupKeychainVaultKey,
  encryptedSecureFiles,
  planVaultKey,
  resolveVaultKey,
  secureFileUnlocksWith,
  VaultUnreadableError,
} from './store/secure-file.js';
export type { KeychainLookup, VaultKeychain, VaultKeyPlan } from './store/secure-file.js';
export { secretVaultIssue } from './store/secret-vault.js';
export * from './store/thread-store.js';
export * from './store/search-chats.js';
export { slimThreadForUiList, slimMessagesForUiList } from './store/thread-list.js';
export type { SetupLogSnapshot } from './store/setup-log.js';
export { emptySetupLog, mergeSetupOutput, readSetupLog } from './store/setup-log.js';
export type { RunLogSnapshot } from './store/run-log.js';
export {
  DEFAULT_RUN_LOG_TAIL_CHARS,
  emptyRunLog,
  readRunLog,
  sliceRunLogOutput,
} from './store/run-log.js';
export * from './store/schedules.js';
export * from './order/order.js';
export { armSchedules, fireSchedule, formatScheduledPrompt } from './orchestrator/schedule-runner.js';
export { armGithubEdgeWatch } from './orchestrator/github-edge-watch.js';
export {
  armListenerWatch,
  listRepoListenersForSettings,
  resetListenerWatchForTests,
  stopListenerWatch,
} from './orchestrator/listener-watch.js';
export {
  discoverRepoListeners,
  listenerKey,
  LISTENERS_DIR,
  LISTENER_EXPIRE,
  LISTENER_RUN,
} from './listeners/discover.js';
export type { DiscoveredListener } from './listeners/discover.js';
export { isListenerExpired, parseListenerExpire } from './listeners/expire.js';
export {
  isRepoListenerEnabled,
  setRepoListenerEnabled,
} from './listeners/enable.js';
export { formatListenerWakePrompt } from './listeners/format-wake.js';
export { applyWakeOnGithubEdges } from './threads/wake-on-github-edges.js';
export { hostKeepsMacAwake } from './host/awake.js';
export { headlessHostBlockedReason, lanRelayUrls, startHeadlessHost } from './host/serve.js';
export { armCliAutoUpdate, stopCliAutoUpdate } from './host/cli-auto-update.js';
export {
  claimDesktopHost,
  releaseDesktopHost,
  desktopHostPidPath,
  isDesktopHostAlive,
  isThisProcessDesktopHost,
  thisProcessShouldDrainAgentQueues,
} from './store/desktop-host.js';
export * from './store/workspaces.js';
export * from './store/global-workspace.js';
export * from './store/lead-agent.js';
export { sendToLead } from './orchestrator/lead-route.js';
export * from './orchestrator/fleet.js';
export * from './orchestrator/org-tree.js';
export * from './git/run.js';
export * from './git/gh-errors.js';
export * from './git/git-auth-mode.js';
export * from './git/worktree.js';
export * from './git/pr-write.js';
export * from './git/stack.js';
export {
  examplePrefixedBranch,
  resolveGitBranchPrefix,
  sanitizeGitBranchPrefix,
} from './git/branch-prefix.js';
export {
  AGENT_GIT_ACTIONS,
  agentGitPrompt,
  resolveSidebarGitPrompt,
} from './git/agent-git-actions.js';
export type { AgentGitAction, SidebarGitAction } from './git/agent-git-actions.js';
export * from './integrations/github.js';
export * from './integrations/cursor-git.js';
export * from './integrations/entire-git.js';
export * from './integrations/linear.js';
export * from './integrations/linear-projects.js';
export * from './integrations/linear-oauth.js';
export * from './integrations/github-issues.js';
export * from './integrations/abletime.js';
export * from './integrations/abletime-mcp.js';
export * from './integrations/abletime-oauth.js';
export * from './integrations/issues.js';
export * from './integrations/optional-services.js';
export * from './integrations/optional-cli.js';
export { setHttpFetchImpl, formatFetchError, httpFetch } from './http/fetch.js';
export {
  applySystemCaEnv,
  bootstrapSystemCa,
  materializeSystemCaBundle,
  trustSystemCertificates,
} from './http/system-ca.js';
export * from './agents/index.js';
export * from './agents/spawn.js';
export * from './agents/message-parts.js';
export * from './agents/tool-images.js';
export * from './agents/usage.js';
export * from './agents/claude-mcp.js';
export * from './agents/instructions.js';
export * from './agents/turn-input.js';
export * from './detect/detect.js';
export * from './hook/settings.js';
export * from './hook/dev-preview.js';
export * from './hook/conductor.js';
export * from './hook/convention-setup.js';
export * from './hook/cursor-worktrees.js';
export * from './diff/diff.js';
export * from './skills/discover.js';
export * from './skills/detached-job-path.js';
export {
  BUNDLED_LONG_RUNNING_PATH,
  LONG_RUNNING_SKILL_COMMAND,
} from './skills/bundled/long-running.js';
export {
  BUNDLED_REPO_LISTENERS_PATH,
  REPO_LISTENERS_SKILL_COMMAND,
} from './skills/bundled/repo-listeners.js';
export * from './composer/expand.js';
export * from './composer/agent-has-replied.js';
export * from './composer/diff-comment.js';
export * from './composer/code-ref.js';
export * from './composer/stage-files.js';
export * from './composer/consume-attachments.js';
export * from './composer/pasted-text.js';
export * from './composer/context-compact.js';
export * from './composer/summarize.js';
export * from './land/land.js';
export * from './threads/create.js';
export * from './threads/implied-first-prompt.js';
export * from './threads/cowboy.js';
export * from './threads/chat-tabs.js';
export * from './threads/chat-link.js';
export * from './threads/chat-preview.js';
export * from './threads/fork-worktree.js';
export * from './threads/workspace-tags.js';
export * from './threads/stack-layers.js';
export * from './threads/adopt.js';
export {
  formatInjectedNoticesForTurn,
  isInjectedNoticeText,
  lastAgentReply,
  pendingInjectedNotices,
} from './threads/injected-notices.js';
export * from './orchestrator/orchestrator.js';
export * from './orchestrator/restart-resume.js';
export {
  deriveTaskState,
  endedOnAskUser,
  isIncompleteTaskState,
  isTerminalTaskState,
  needsCoordinatorAction,
} from './orchestrator/task-state.js';
export type { TaskState } from './orchestrator/task-state.js';
export { outboundReplyFromTurn } from './orchestrator/outbound-turn-reply.js';
export type {
  OutboundTurnCopy,
  OutboundTurnSnapshot,
} from './orchestrator/outbound-turn-reply.js';
export {
  formatAskUserNotifyMessage,
  formatNotifyOrchestratorPrompt,
  notifyOrchestrator,
  shouldNotifyOrchestrator,
} from './orchestrator/notify-orchestrator.js';
export type {
  NotifyOrchestratorReason,
  NotifyOrchestratorResult,
} from './orchestrator/notify-orchestrator.js';
export {
  isSetupLastError,
  isStaleLastErrorDuringTurn,
  shouldStampSetupLastError,
} from './orchestrator/setup-last-error.js';
export * from './review/request-review.js';
export * from './paths/workspace-scratch.js';
export * from './plan/ask-user.js';
export * from './plan/plan-present.js';
export * from './plan/plan-file.js';
export {
  coordinatorSystemPrompt,
  coordinatorTurnReminder,
  SLACK_REPLY_FORMATTING,
  ensureGlobalCoordinatorCwd,
  formatWorkspaceInventory,
  enrichWorkspacesWithGithub,
  COORDINATOR_TOOL_PLAYBOOK,
} from './orchestrator/coordinator-prompt.js';
export type { WorkspaceInventoryEntry } from './orchestrator/coordinator-prompt.js';
export * from './git/apply-into-main.js';
export * from './git/clone-repo.js';
export * from './git/orphan-cleanup.js';
export {
  HISTORY_MAX_COUNT_DEFAULT,
  HISTORY_MAX_COUNT_MAX,
  HISTORY_MAX_COUNT_MIN,
  HISTORY_MAX_DAYS_DEFAULT,
  HISTORY_MAX_DAYS_MAX,
  HISTORY_DISCARDED_TEXT,
  clampHistoryMaxCount,
  clampHistoryMaxDays,
  isHistoryRetentionStub,
  planHistoryAgePurge,
  planHistoryRetention,
} from './store/history-retention.js';
export type { HistoryRetentionPlan } from './store/history-retention.js';
export { cleanupArchivedHistory, shouldRunHistoryCleanup } from './store/history-cleanup.js';
export type { HistoryCleanupResult } from './store/history-cleanup.js';
export {
  HISTORY_SIGNALS_LIMIT_DEFAULT,
  digestHistorySignals,
  formatHistorySignals,
  parseHistorySince,
  readHistorySignals,
} from './store/history-signals.js';
export type {
  HistorySignal,
  HistorySignalKind,
  HistorySignalOwner,
  HistorySignalSample,
  HistorySignalsDigest,
} from './store/history-signals.js';
export * from './replay/index.js';
export { startMcpServer } from './mcp/server.js';
export * from './remote-mcp.js';
export {
  AGENT_RPC_PROTOCOL_VERSION,
  AGENT_RPC_NATIVE_ENV,
  startAgentRpcServer,
  stopAgentRpcServer,
  getAgentRpcServer,
  readAgentRuntimeMetadata,
  agentRpcConnectFromMetadata,
} from './agent-rpc/index.js';
export type { AgentRuntimeMetadata, AgentRpcConnect } from './agent-rpc/index.js';
export {
  sideboardMcpProfile,
  SIDEBOARD_MCP_PROFILE_ENV,
  WORKTREE_MCP_TOOLS,
  WORKTREE_LINEAR_MCP_TOOLS,
  WORKTREE_GITHUB_MCP_TOOLS,
  WORKTREE_ABLETIME_MCP_TOOLS,
} from './mcp/profile.js';
export type { SideboardMcpProfile } from './mcp/profile.js';
export type {
  IpcApi,
  CloudConnectStatus,
  SlackListenStatus,
  RemoteHostStatus,
  WorktreeOpener,
  WorktreeOpenerId,
} from './ipc/types.js';
export {
  loadHomeBoardInputs,
  getHomeBoardInputs,
  clearHomeBoardCache,
} from './board/load-home-board.js';
export {
  addBoardPin,
  removeBoardPin,
  listBoardPins,
  clearBoardPins,
} from './board/board-pins.js';
export {
  HOME_BOARD_CACHE_TTL_MS,
  isHomeBoardThread,
  findLiveThreadForCreate,
  findLiveThreadForCreateSource,
  groupHomeBoardWorktrees,
  classifyWorktreeColumn,
  classifyWorktreeListBadges,
  reviewLabelForRepo, worktreePrLabelFacts, PR_LABEL_WORD, prLabel,
  worktreeBoardStatus,
  isPersonNeedsYouSource,
  personNeedsYouBlock,
  personWorktreeAgentBlock,
  sidebarParentSelectId,
  sidebarQuestionThreadId,
  sidebarRowAgentBlock,
  visibleAgentBlock,
  worktreeAgentBlock,
  DEFAULT_WORKTREE_SORT,
} from './board/home-board.js';
export { refreshWorktreeIssueBlocked } from './board/issue-blocked-sync.js';
export * from './attention-exports.js';
export type {
  AddBoardPinInput,
  BoardPin,
  HomeBoardLoaded,
  HomeBoardRemoteData,
  WorktreeListBadge, PrLabel, PrLabelFacts, PrLabelId, PrViewerRole,
  WorktreeSortMode,
} from './board/home-board.js';
export { loadBrightsyConfig, brightsyConfigPath } from './brightsy/config.js';
export {
  BrightsySideboardApi,
  formatBrightsyFetchError,
  taskMessageText,
} from './brightsy/api.js';
export {
  CLOUD_ORCHESTRATOR_GOAL,
  CLOUD_COORDINATOR_BUSY_REPLY,
  CLOUD_COORDINATOR_CANCELED_REPLY,
  CLOUD_COORDINATOR_INPUT_REQUIRED_REPLY,
  CLOUD_COORDINATOR_STOPPED_REPLY,
  CLOUD_COORDINATOR_TIMEOUT_REPLY,
  SIDEBOARD_FORCE_STOP,
  parseForceStopMessage,
  formatCloudTurnReply,
  runCloudConnect,
} from './brightsy/cloud-connect.js';
export type {
  CloudConnectAgent,
  CloudConnectOptions,
} from './brightsy/cloud-connect.js';
export {
  listBrightsyAccounts,
  getBrightsySession,
  switchBrightsyAccount,
} from './brightsy/accounts.js';
export type {
  BrightsyAccount,
  BrightsySession,
  ConnectedBrightsyTeamInfo,
} from './brightsy/accounts.js';
export {
  listConnectedBrightsyTeams,
  connectBrightsyTeam,
  disconnectBrightsyTeam,
  brightsyMcpServerName,
  ensureConnectedBrightsyTeamTokens,
} from './brightsy/connected-teams.js';
export {
  BRIGHTSY_OAUTH_CLIENT_ID,
  BRIGHTSY_OAUTH_REDIRECT,
  brightsyAccessTokenNeedsRefresh,
  ensureBrightsyLocalConfigFresh,
  ensureBrightsyOAuthClientId,
  normalizeBrightsyEndpoint,
  refreshBrightsyAccessToken,
  registerBrightsyOAuthClient,
} from './brightsy/oauth.js';
export {
  isBrightsyConnected,
  promptMentionsBrightsy,
  shouldInjectBrightsyMcp,
  threadRequestsBrightsyMcp,
  writeInjectedMcpConfig,
  brightsyMcpAllowedTools,
  BRIGHTSY_MCP_ALLOWED_TOOLS,
  SIDEBOARD_MCP_ALLOWED_TOOLS,
} from './agents/injected-mcp.js';
export {
  mergeSideboardIntoMcpServersJson,
  registerPackagedUserMcpClients,
  userClaudeMcpConfigPath,
  userCursorMcpConfigPath,
} from './agents/user-mcp-config.js';
export {
  isInjectedOrchMcpName,
  userMcpNamesToDisable,
} from './agents/orch-mcp-isolation.js';
export { closeMcpUiHost, getMcpUiHost } from './mcp-ui/host.js';
export { isMcpAppCandidateName, mcpAppsAgent, type McpAppAgent } from './mcp-ui/app-agents.js';
export { stashMcpAppModelContext } from './mcp-ui/model-context.js';
export { sendCardMessage } from './mcp-ui/card-message.js';
export { mcpUiContentSecurityPolicy, type McpUiView } from './mcp-ui/meta.js';
export {
  listSlackWorkspaces,
  disconnectSlackWorkspace,
  getSlackWorkspace,
} from './slack/workspaces.js';
export type { SlackWorkspaceInfo } from './slack/workspaces.js';
export {
  startSlackOAuth,
  slackOAuthCredentials,
  hasBakedSlackOAuth,
  isSlackOAuthCancelled,
  SlackOAuthCancelledError,
  SLACK_OAUTH_CANCELLED,
  SLACK_OAUTH_REDIRECT,
  slackOAuthResultUrl,
} from './slack/oauth.js';
export { createSlackOrgApp, saveSlackOrgCredentials } from './slack/org-app-client.js';
export { mergeSlackClientIds } from './slack/client-ids.js';
export type { SlackOrgRegistration } from './slack/org-app-client.js';
export {
  BAKED_SLACK_CLIENT_ID,
  BAKED_SLACK_RELAY_URL,
  slackRelayUrl,
} from './slack/baked-app.js';
export {
  runSlackListen,
  handleSlackInbound,
  interruptSlackCoordinatorForInbound,
  formatSlackInboundPrompt,
  formatSlackSignedReply,
  formatSlackWorkingText,
  ackSlackInboundSeen,
  resolveSlackListenMode,
  isInboundForThisDesktop,
  SLACK_LISTEN_STOPPED_REPLY,
  SLACK_LISTEN_TIMEOUT_REPLY,
  SLACK_LISTEN_INPUT_REQUIRED_REPLY,
  formatSlackTurnReply,
  SLACK_SEEN_REACTION,
  SLACK_PROGRESS_DELAY_MS,
  SLACK_PROGRESS_EDIT_MS,
} from './slack/listen.js';
export type { SlackListenOptions, SlackInboundMessage } from './slack/listen.js';
export { RemoteHub } from './remote/hub.js';
export { runRemoteHost } from './remote/client.js';
export { ensurePhoneReviewPrs } from './remote/phone-review-prs.js';
export type { RemoteHostHandle, RemoteHostClientOptions } from './remote/client.js';
export {
  handleRemoteInbound,
  formatRemotePrompt,
  isRemoteStopCommand,
} from './remote/listen.js';
export {
  remoteRelayUrl,
  normalizeRemoteRelayUrl,
  BAKED_REMOTE_RELAY_URL,
  REMOTE_RELAY_PATH,
} from './remote/protocol.js';
export type { RemoteServerMessage, RemoteAskQuestion } from './remote/protocol.js';
export {
  disconnectRemoteAccount,
  forgetRemoteAccountMac,
  isRemoteAccountLoginCancelled,
  listRemoteAccountMacs,
  remoteAccountHttpOrigin,
  startRemoteAccountLogin,
} from './relay/account-login.js';
export type { RelayAccountProvider, RemoteAccountMac, RemoteAccountSession } from './relay/account-login.js';
export { SlackRelayHub } from './slack/relay-hub.js';
export { startRelayServer } from './relay/server.js';
export type { RelayServerOptions, RelayServerHandle } from './relay/server.js';
export * from './cloud-exports.js';
export { runSlackRelayClient } from './slack/relay-client.js';
export type { SlackRelayClientOptions } from './slack/relay-client.js';
export {
  recordSlackOutboundWatch,
  listSlackOutboundWatches,
  pollSlackOutboundWatches,
  slackArchiveUrl,
  formatSlackExternalReplyPrompt,
  isSlackExternalReplyPrompt,
  pendingSlackExternalReplies,
  formatSlackRepliesForTurn,
  formatSlackReplyContinuePrompt,
} from './slack/outbound-watch.js';
export type {
  SlackOutboundWatch,
  SlackOutboundReply,
} from './slack/outbound-watch.js';
export {
  parseSlackRelayClientMessage,
  parseSlackRelayServerMessage,
} from './slack/relay-protocol.js';
export * from './computer-use/bridge.js';
export * from './computer-use/computer-use.js';
export * from './computer-use/evidence.js';
export type {
  SlackRelayClientMessage,
  SlackRelayServerMessage,
} from './slack/relay-protocol.js';
/** F14: the file mirror (docs/system/self-hosted-cloud.md §25.1). Namespaced: its names are generic (`transfer`, `acknowledge`). */
export * as fileMirror from './mirror/index.js';
