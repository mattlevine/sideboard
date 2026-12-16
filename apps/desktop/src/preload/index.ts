import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import type { IpcApi } from '@sideboard-ai/core';
import { attentionApi } from './attention-api';

/** Subscribe to one main-process channel; returns the unsubscribe. */
function listen<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, payload: T) => listener(payload);
  ipcRenderer.on(channel, handler);
  return () => void ipcRenderer.removeListener(channel, handler);
}

const api: IpcApi = {
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },
  detectAgents: () => ipcRenderer.invoke('detectAgents'),
  getAgentSetupInfo: (agent) => ipcRenderer.invoke('getAgentSetupInfo', agent),
  installAgent: (agent) => ipcRenderer.invoke('installAgent', agent),
  loginAgent: (agent) => ipcRenderer.invoke('loginAgent', agent),
  addManagedAccount: (kind, label) => ipcRenderer.invoke('addManagedAccount', kind, label),
  selectManagedAccount: (kind, accountId) =>
    ipcRenderer.invoke('selectManagedAccount', kind, accountId),
  removeManagedAccount: (id) => ipcRenderer.invoke('removeManagedAccount', id),
  renameManagedAccount: (id, label) => ipcRenderer.invoke('renameManagedAccount', id, label),
  loginManagedAccount: (id) => ipcRenderer.invoke('loginManagedAccount', id),
  setDockBadge: (count, visibleThreadId) => ipcRenderer.invoke('setDockBadge', count, visibleThreadId),
  ...attentionApi,
  getAppSettings: () => ipcRenderer.invoke('getAppSettings'),
  saveAppSettings: (settings) => ipcRenderer.invoke('saveAppSettings', settings),
  updateAppEnvironment: (patch) => ipcRenderer.invoke('updateAppEnvironment', patch),
  updateClaudeSettings: (patch) => ipcRenderer.invoke('updateClaudeSettings', patch),
  updateAgentExecutable: (agent, executablePath) =>
    ipcRenderer.invoke('updateAgentExecutable', agent, executablePath),
  pickClaudeExecutable: () => ipcRenderer.invoke('pickClaudeExecutable'),
  pickAgentExecutable: (agent) => ipcRenderer.invoke('pickAgentExecutable', agent),
  resolveSystemClaudePath: () => ipcRenderer.invoke('resolveSystemClaudePath'),
  resolveSystemAgentPath: (agent) => ipcRenderer.invoke('resolveSystemAgentPath', agent),
  openClaudeUserSettings: () => ipcRenderer.invoke('openClaudeUserSettings'),
  listBrightsyChatTargets: () => ipcRenderer.invoke('listBrightsyChatTargets'),
  listCursorModels: () => ipcRenderer.invoke('listCursorModels'),
  listCodexModels: () => ipcRenderer.invoke('listCodexModels'),
  listOpencodeModels: () => ipcRenderer.invoke('listOpencodeModels'),
  getClaudeUsage: (refresh) => ipcRenderer.invoke('getClaudeUsage', refresh),
  getBrightsySession: () => ipcRenderer.invoke('getBrightsySession'),
  getBrightsyCmsAuth: () => ipcRenderer.invoke('getBrightsyCmsAuth'),
  switchBrightsyAccount: (accountIdOrSlug) =>
    ipcRenderer.invoke('switchBrightsyAccount', accountIdOrSlug),
  connectBrightsyTeam: (accountIdOrSlug) =>
    ipcRenderer.invoke('connectBrightsyTeam', accountIdOrSlug),
  disconnectBrightsyTeam: (accountIdOrSlug) =>
    ipcRenderer.invoke('disconnectBrightsyTeam', accountIdOrSlug),
  getCloudConnectStatus: () => ipcRenderer.invoke('getCloudConnectStatus'),
  setCloudConnect: (opts) => ipcRenderer.invoke('setCloudConnect', opts),
  updateBrightsySettings: (patch) =>
    ipcRenderer.invoke('updateBrightsySettings', patch),
  updateAdvancedSettings: (patch) =>
    ipcRenderer.invoke('updateAdvancedSettings', patch),
  importAgentDoneSound: () => ipcRenderer.invoke('importAgentDoneSound'),
  clearAgentDoneCustomSound: () => ipcRenderer.invoke('clearAgentDoneCustomSound'),
  getAgentDoneCustomSound: () => ipcRenderer.invoke('getAgentDoneCustomSound'),
  updateIntegrationsSettings: (patch) =>
    ipcRenderer.invoke('updateIntegrationsSettings', patch),
  updateDefaultsSettings: (patch) =>
    ipcRenderer.invoke('updateDefaultsSettings', patch),
  updateProjectProfileSettings: (repoPath, patch) =>
    ipcRenderer.invoke('updateProjectProfileSettings', repoPath, patch),
  getGitHubStatus: () => ipcRenderer.invoke('getGitHubStatus'),
  getCursorGitStatus: () => ipcRenderer.invoke('getCursorGitStatus'),
  loginCursorGit: () => ipcRenderer.invoke('loginCursorGit'),
  setupCursorGit: () => ipcRenderer.invoke('setupCursorGit'),
  getEntireGitStatus: () => ipcRenderer.invoke('getEntireGitStatus'),
  loginEntireGit: () => ipcRenderer.invoke('loginEntireGit'),
  getSlackWorkspaces: () => ipcRenderer.invoke('getSlackWorkspaces'),
  startSlackOAuth: (clientId) => ipcRenderer.invoke('startSlackOAuth', clientId),
  cancelSlackOAuth: () => ipcRenderer.invoke('cancelSlackOAuth'),
  createSlackOrgApp: () => ipcRenderer.invoke('createSlackOrgApp'),
  saveSlackOrgCredentials: (input) => ipcRenderer.invoke('saveSlackOrgCredentials', input),
  addSlackClientId: (clientId) => ipcRenderer.invoke('addSlackClientId', clientId),
  removeSlackClientId: (clientId) => ipcRenderer.invoke('removeSlackClientId', clientId),
  startLinearOAuth: () => ipcRenderer.invoke('startLinearOAuth'),
  cancelLinearOAuth: () => ipcRenderer.invoke('cancelLinearOAuth'),
  disconnectLinear: () => ipcRenderer.invoke('disconnectLinear'),
  connectAbleTime: (input) => ipcRenderer.invoke('connectAbleTime', input),
  startAbleTimeOAuth: (host) => ipcRenderer.invoke('startAbleTimeOAuth', host),
  cancelAbleTimeOAuth: () => ipcRenderer.invoke('cancelAbleTimeOAuth'),
  disconnectAbleTime: () => ipcRenderer.invoke('disconnectAbleTime'),
  connectOptionalService: (input) => ipcRenderer.invoke('connectOptionalService', input),
  disconnectOptionalService: (id) => ipcRenderer.invoke('disconnectOptionalService', id),
  detectOptionalServiceClis: () => ipcRenderer.invoke('detectOptionalServiceClis'),
  installOptionalServiceCli: (id) => ipcRenderer.invoke('installOptionalServiceCli', id),
  ensureAbleTimeTask: (input) => ipcRenderer.invoke('ensureAbleTimeTask', input),
  disconnectSlackWorkspace: (teamId) =>
    ipcRenderer.invoke('disconnectSlackWorkspace', teamId),
  getSlackListenStatus: () => ipcRenderer.invoke('getSlackListenStatus'),
  getRemoteStatus: () => ipcRenderer.invoke('getRemoteStatus'),
  requestRemotePairingCode: () => ipcRenderer.invoke('requestRemotePairingCode'),
  startRemoteAccountLogin: (provider) => ipcRenderer.invoke('startRemoteAccountLogin', provider),
  disconnectRemoteAccount: () => ipcRenderer.invoke('disconnectRemoteAccount'),
  listRemoteAccountMacs: () => ipcRenderer.invoke('listRemoteAccountMacs'),
  forgetRemoteAccountMac: (deviceId) => ipcRenderer.invoke('forgetRemoteAccountMac', deviceId),
  listRemoteCloudHosts: () => ipcRenderer.invoke('listRemoteCloudHosts'),
  getCloudStatus: () => ipcRenderer.invoke('getCloudStatus'),
  onCloudChanged: (listener) => listen('cloud:changed', listener),
  listCloudCandidates: () => ipcRenderer.invoke('listCloudCandidates'),
  approveCloudHost: (ids, cloudOnly) => ipcRenderer.invoke('approveCloudHost', ids, cloudOnly),
  createCloudWorkspace: (input) => ipcRenderer.invoke('createCloudWorkspace', input),
  confirmCloudOnly: (ids) => ipcRenderer.invoke('confirmCloudOnly', ids),
  answerCloudMcpAsk: (askId, decision) => ipcRenderer.invoke('answerCloudMcpAsk', askId, decision),
  getCloudMcpPolicy: () => ipcRenderer.invoke('getCloudMcpPolicy'),
  setCloudMcpPolicy: (change, confirmed) => ipcRenderer.invoke('setCloudMcpPolicy', change, confirmed),
  listCloudRows: () => ipcRenderer.invoke('listCloudRows'),
  answerCloudAsk: (workspaceId, chatId, askId, answer) => ipcRenderer.invoke('answerCloudAsk', workspaceId, chatId, askId, answer),
  lockMyCloud: () => ipcRenderer.invoke('lockMyCloud'),
  listCloudClients: () => ipcRenderer.invoke('listCloudClients'),
  removeCloudClient: (publicKey) => ipcRenderer.invoke('removeCloudClient', publicKey),
  listCloudSecrets: () => ipcRenderer.invoke('listCloudSecrets'),
  revokeCloudSecret: (id, version) => ipcRenderer.invoke('revokeCloudSecret', id, version),
  getCloudStack: () => ipcRenderer.invoke('getCloudStack'),
  setSlackListen: (opts) => ipcRenderer.invoke('setSlackListen', opts),
  getCaffeinateHold: () => ipcRenderer.invoke('getCaffeinateHold'),
  onCaffeinateHoldChanged: (listener) => listen('caffeinate-hold:changed', listener),
  getConnectorStatus: () => ipcRenderer.invoke('getConnectorStatus'),
  approveConnector: (code) => ipcRenderer.invoke('approveConnector', code),
  denyConnector: (code) => ipcRenderer.invoke('denyConnector', code),
  revokeConnector: (grantId) => ipcRenderer.invoke('revokeConnector', grantId),
  onConnectorChanged: (listener) => listen('connector:changed', listener),
  listIssues: (repoPath, opts) => ipcRenderer.invoke('listIssues', repoPath, opts),
  loadHomeBoard: (opts) => ipcRenderer.invoke('loadHomeBoard', opts),
  needsYouReviewPrs: (opts) => ipcRenderer.invoke('needsYouReviewPrs', opts),
  addBoardItem: (input) => ipcRenderer.invoke('addBoardItem', input),
  removeBoardItem: (id) => ipcRenderer.invoke('removeBoardItem', id),
  listBranches: (repoPath, opts) => ipcRenderer.invoke('listBranches', repoPath, opts),
  switchThreadBranch: (threadRef, branchName) =>
    ipcRenderer.invoke('switchThreadBranch', threadRef, branchName),
  listPrs: (repoPath) => ipcRenderer.invoke('listPrs', repoPath),
  listLinearIssues: (agent, repoPath) => ipcRenderer.invoke('listLinearIssues', agent, repoPath),
  resolveRepoRoot: (cwd) => ipcRenderer.invoke('resolveRepoRoot', cwd),
  getThreads: (includeArchived) => ipcRenderer.invoke('getThreads', includeArchived),
  getThread: (idOrRef) => ipcRenderer.invoke('getThread', idOrRef),
  getThreadSlim: (idOrRef) => ipcRenderer.invoke('getThreadSlim', idOrRef),
  getChatPreview: (idOrRef) => ipcRenderer.invoke('getChatPreview', idOrRef),
  getChatTurnImage: (idOrRef) => ipcRenderer.invoke('getChatTurnImage', idOrRef),
  getRuntime: () => ipcRenderer.invoke('getRuntime'),
  setMaxConcurrent: (n) => ipcRenderer.invoke('setMaxConcurrent', n),
  createThread: (input) => ipcRenderer.invoke('createThread', input),
  createChatTab: (input) => ipcRenderer.invoke('createChatTab', input),
  requestReview: (threadRef) => ipcRenderer.invoke('requestReview', threadRef),
  forkChatTab: (input) => ipcRenderer.invoke('forkChatTab', input),
  forkThreadWorktree: (input) => ipcRenderer.invoke('forkThreadWorktree', input),
  renameThread: (threadRef, title) => ipcRenderer.invoke('renameThread', threadRef, title),
  dismissAskUser: (threadRef, signature) =>
    ipcRenderer.invoke('dismissAskUser', threadRef, signature),
  setWorkspaceTags: (threadRef, tags) => ipcRenderer.invoke('setWorkspaceTags', threadRef, tags),
  setWakeOnGithubEdges: (threadRef, enabled) =>
    ipcRenderer.invoke('setWakeOnGithubEdges', threadRef, enabled),
  listRepoListeners: () => ipcRenderer.invoke('listRepoListeners'),
  setRepoListenerEnabled: (repoPath, id, enabled) =>
    ipcRenderer.invoke('setRepoListenerEnabled', repoPath, id, enabled),
  listMcpServers: () => ipcRenderer.invoke('listMcpServers'),
  saveMcpServer: (input) => ipcRenderer.invoke('saveMcpServer', input),
  setMcpServerEnabled: (id, enabled) => ipcRenderer.invoke('setMcpServerEnabled', id, enabled),
  removeMcpServer: (id) => ipcRenderer.invoke('removeMcpServer', id),
  testMcpServer: (id) => ipcRenderer.invoke('testMcpServer', id),
  connectMcpServer: (id) => ipcRenderer.invoke('connectMcpServer', id),
  cancelMcpServerConnect: (id) => ipcRenderer.invoke('cancelMcpServerConnect', id),
  disconnectMcpServer: (id) => ipcRenderer.invoke('disconnectMcpServer', id),
  onMcpServersChanged: (listener) => listen('mcpServers:changed', listener),
  needsManualWindowDrag: () => ipcRenderer.invoke('needsManualWindowDrag'),
  windowDragStart: (point) => ipcRenderer.invoke('windowDragStart', point),
  windowDragMove: (point) => ipcRenderer.invoke('windowDragMove', point),
  windowDragEnd: () => ipcRenderer.invoke('windowDragEnd'),
  windowDragToggleMaximize: () => ipcRenderer.invoke('windowDragToggleMaximize'),
  setAttachments: (threadRef, attachments) =>
    ipcRenderer.invoke('setAttachments', threadRef, attachments),
  attachComposerFiles: (threadRef, opts) =>
    ipcRenderer.invoke('attachComposerFiles', threadRef, opts),
  listWorktreeChats: (threadRef) => ipcRenderer.invoke('listWorktreeChats', threadRef),
  listWorkspaces: () => ipcRenderer.invoke('listWorkspaces'),
  addWorkspace: (repoPath) => ipcRenderer.invoke('addWorkspace', repoPath),
  removeWorkspace: (repoPath) => ipcRenderer.invoke('removeWorkspace', repoPath),
  adopt: (input) => ipcRenderer.invoke('adopt', input),
  listConductor: () => ipcRenderer.invoke('listConductor'),
  adoptFromConductor: (workspaceId) => ipcRenderer.invoke('adoptFromConductor', workspaceId),
  sendToThread: (threadRef, prompt) => ipcRenderer.invoke('sendToThread', threadRef, prompt),
  sendMcpAppMessage: (threadRef, prompt) => ipcRenderer.invoke('sendMcpAppMessage', threadRef, prompt),
  answerToolPermission: (id, decision) =>
    ipcRenderer.invoke('answerToolPermission', id, decision),
  editQueuedMessage: (threadRef, index, text) =>
    ipcRenderer.invoke('editQueuedMessage', threadRef, index, text),
  removeQueuedMessage: (threadRef, index) =>
    ipcRenderer.invoke('removeQueuedMessage', threadRef, index),
  sendQueuedMessageNow: (threadRef, index) =>
    ipcRenderer.invoke('sendQueuedMessageNow', threadRef, index),
  setAutonomy: (threadRef, autonomy) => ipcRenderer.invoke('setAutonomy', threadRef, autonomy),
  setThreadOptions: (threadRef, patch) =>
    ipcRenderer.invoke('setThreadOptions', threadRef, patch),
  fanOut: (threadRefs, prompt) => ipcRenderer.invoke('fanOut', threadRefs, prompt),
  startOrchestration: (opts) => ipcRenderer.invoke('startOrchestration', opts),
  listSchedules: () => ipcRenderer.invoke('listSchedules'),
  listOrder: () => ipcRenderer.invoke('listOrder'),
  setOrderDependency: (input) => ipcRenderer.invoke('setOrderDependency', input),
  clearOrderDependency: (id) => ipcRenderer.invoke('clearOrderDependency', id),
  satisfyOrderDependency: (id, satisfied) =>
    ipcRenderer.invoke('satisfyOrderDependency', id, satisfied),
  onOrderChanged: (listener) => {
    const handler = () => listener();
    ipcRenderer.on('order:changed', handler);
    return () => {
      ipcRenderer.removeListener('order:changed', handler);
    };
  },
  createSchedule: (input) => ipcRenderer.invoke('createSchedule', input),
  updateSchedule: (id, patch) => ipcRenderer.invoke('updateSchedule', id, patch),
  deleteSchedule: (id) => ipcRenderer.invoke('deleteSchedule', id),
  runSchedule: (id) => ipcRenderer.invoke('runSchedule', id),
  onSchedulesChanged: (listener) => {
    const handler = () => listener();
    ipcRenderer.on('schedules:changed', handler);
    return () => {
      ipcRenderer.removeListener('schedules:changed', handler);
    };
  },
  createGlobalChat: (opts) => ipcRenderer.invoke('createGlobalChat', opts),
  ensureCloudCoordinator: (agent) =>
    ipcRenderer.invoke('ensureCloudCoordinator', agent),
  getLeadAgent: () => ipcRenderer.invoke('getLeadAgent'),
  ensureLeadAgent: () => ipcRenderer.invoke('ensureLeadAgent'),
  setLeadRole: (role) => ipcRenderer.invoke('setLeadRole', role),
  setLeadMemory: (text) => ipcRenderer.invoke('setLeadMemory', text),
  undoLeadMemory: () => ipcRenderer.invoke('undoLeadMemory'),
  stopThread: (threadRef) => ipcRenderer.invoke('stopThread', threadRef),
  getDiff: (threadRef, opts) => ipcRenderer.invoke('getDiff', threadRef, opts),
  getWorktreeDirtyStat: (threadRef) =>
    ipcRenderer.invoke('getWorktreeDirtyStat', threadRef),
  initializeGit: (threadRef) => ipcRenderer.invoke('initializeGit', threadRef),
  getPrChecks: (threadRef) => ipcRenderer.invoke('getPrChecks', threadRef),
  getPrMeta: (threadRef) => ipcRenderer.invoke('getPrMeta', threadRef),
  refreshIssueBlocked: (threadRef) => ipcRenderer.invoke('refreshIssueBlocked', threadRef),
  getPrStack: (threadRef) => ipcRenderer.invoke('getPrStack', threadRef),
  openPrStackLayers: (threadRef, opts) =>
    ipcRenderer.invoke('openPrStackLayers', threadRef, opts),
  addStackLayer: (threadRef, branchName, opts) =>
    ipcRenderer.invoke('addStackLayer', threadRef, branchName, opts),
  initStackFromThread: (threadRef, opts) =>
    ipcRenderer.invoke('initStackFromThread', threadRef, opts),
  createPrStack: (input) => ipcRenderer.invoke('createPrStack', input),
  getPrDetails: (threadRef) => ipcRenderer.invoke('getPrDetails', threadRef),
  listFiles: (threadRef) => ipcRenderer.invoke('listFiles', threadRef),
  listEvidence: (threadRef) => ipcRenderer.invoke('listEvidence', threadRef),
  statPath: (threadRef, relativePath) =>
    ipcRenderer.invoke('statPath', threadRef, relativePath),
  readFile: (threadRef, relativePath, tail) =>
    ipcRenderer.invoke('readFile', threadRef, relativePath, tail),
  readFileForUpload: (threadRef, relativePath) =>
    ipcRenderer.invoke('readFileForUpload', threadRef, relativePath),
  writeFile: (threadRef, relativePath, content) =>
    ipcRenderer.invoke('writeFile', threadRef, relativePath, content),
  watchOpenFile: (threadRef, relativePath) =>
    ipcRenderer.invoke('watchOpenFile', threadRef, relativePath),
  unwatchOpenFile: () => ipcRenderer.invoke('unwatchOpenFile'),
  onOpenFileChanged: (listener) => {
    const handler = (
      _event: IpcRendererEvent,
      payload: { threadRef: string; path: string },
    ) => listener(payload);
    ipcRenderer.on('file:changed', handler);
    return () => {
      ipcRenderer.removeListener('file:changed', handler);
    };
  },
  listSkills: (threadRef) => ipcRenderer.invoke('listSkills', threadRef),
  listSkillsForRepo: (repoPath) => ipcRenderer.invoke('listSkillsForRepo', repoPath),
  openInEditor: (threadRef, editor, relativePath) =>
    ipcRenderer.invoke('openInEditor', threadRef, editor, relativePath),
  openWorktree: (threadRef, target) => ipcRenderer.invoke('openWorktree', threadRef, target),
  listWorktreeOpeners: () => ipcRenderer.invoke('listWorktreeOpeners'),
  runDevScript: (threadRef, scriptName) =>
    ipcRenderer.invoke('runDevScript', threadRef, scriptName),
  stopDevScript: (threadRef, scriptName) =>
    ipcRenderer.invoke('stopDevScript', threadRef, scriptName),
  listRunScripts: (threadRef) => ipcRenderer.invoke('listRunScripts', threadRef),
  getActiveRuns: (threadRef) => ipcRenderer.invoke('getActiveRuns', threadRef),
  previewLand: (threadRef) => ipcRenderer.invoke('previewLand', threadRef),
  confirmLand: (threadRef, opts) => ipcRenderer.invoke('confirmLand', threadRef, opts),
  markPrReady: (threadRef) => ipcRenderer.invoke('markPrReady', threadRef),
  mergePr: (threadRef) => ipcRenderer.invoke('mergePr', threadRef),
  askGit: (threadRef, action) => ipcRenderer.invoke('askGit', threadRef, action),
  archiveThread: (threadRef) => ipcRenderer.invoke('archiveThread', threadRef),
  purgeThread: (threadRef, opts) => ipcRenderer.invoke('purgeThread', threadRef, opts),
  restoreThread: (threadRef) => ipcRenderer.invoke('restoreThread', threadRef),
  applyIntoMain: (threadRef, opts) => ipcRenderer.invoke('applyIntoMain', threadRef, opts),
  cloneRepo: (url, name) => ipcRenderer.invoke('cloneRepo', url, name),
  listOrphanWorktrees: (repoPath) => ipcRenderer.invoke('listOrphanWorktrees', repoPath),
  cleanupOrphans: (opts) => ipcRenderer.invoke('cleanupOrphans', opts),
  cleanupHistory: (opts) => ipcRenderer.invoke('cleanupHistory', opts),
  searchHistoryChats: (query, limit) => ipcRenderer.invoke('searchHistoryChats', query, limit),
  bestOfN: (opts) => ipcRenderer.invoke('bestOfN', opts),
  attachThread: (threadRef) => ipcRenderer.invoke('attachThread', threadRef),
  terminal: {
    start: (threadRef, cols, rows, pane) =>
      ipcRenderer.invoke('terminal:start', threadRef, cols, rows, pane),
    attach: (threadRef, cols, rows) =>
      ipcRenderer.invoke('terminal:attach', threadRef, cols, rows),
    snapshot: (id) => ipcRenderer.invoke('terminal:snapshot', id),
    write: (id, data) => ipcRenderer.invoke('terminal:write', id, data),
    resize: (id, cols, rows) => ipcRenderer.invoke('terminal:resize', id, cols, rows),
    kill: (id) => ipcRenderer.invoke('terminal:kill', id),
    onData: (listener) => {
      const handler = (
        _event: IpcRendererEvent,
        payload: { id: string; data: string },
      ) => listener(payload);
      ipcRenderer.on('terminal:data', handler);
      return () => ipcRenderer.removeListener('terminal:data', handler);
    },
    onExit: (listener) => {
      const handler = (
        _event: IpcRendererEvent,
        payload: { id: string; exitCode: number | null },
      ) => listener(payload);
      ipcRenderer.on('terminal:exit', handler);
      return () => ipcRenderer.removeListener('terminal:exit', handler);
    },
  },
  getRepoPath: () => ipcRenderer.invoke('getRepoPath'),
  setRepoPath: (path) => ipcRenderer.invoke('setRepoPath', path),
  pickRepoPath: () => ipcRenderer.invoke('pickRepoPath'),
  pickFiles: (threadRef) => ipcRenderer.invoke('pickFiles', threadRef ?? null),
  askMicrophoneAccess: () => ipcRenderer.invoke('askMicrophoneAccess') as Promise<boolean>,
  transcribeDictation: (wavBase64, locale) =>
    ipcRenderer.invoke('transcribeDictation', wavBase64, locale) as Promise<string>,
  startLiveDictation: (locale) =>
    ipcRenderer.invoke('startLiveDictation', locale) as Promise<void>,
  pushLiveDictationAudio: (pcm16Base64) => {
    ipcRenderer.send('liveDictationAudio', pcm16Base64);
  },
  stopLiveDictation: () => ipcRenderer.invoke('stopLiveDictation') as Promise<void>,
  onLiveDictationTranscript: (listener) => {
    const handler = (
      _event: IpcRendererEvent,
      payload: { text: string; isFinal: boolean },
    ) => listener(payload);
    ipcRenderer.on('liveDictationTranscript', handler);
    return () => ipcRenderer.removeListener('liveDictationTranscript', handler);
  },
  onLiveDictationError: (listener) => {
    const handler = (_event: IpcRendererEvent, payload: { message: string }) =>
      listener(payload);
    ipcRenderer.on('liveDictationError', handler);
    return () => ipcRenderer.removeListener('liveDictationError', handler);
  },
  getDictationPrivacyHelp: () =>
    ipcRenderer.invoke('getDictationPrivacyHelp') as Promise<{ packaged: boolean }>,
  attachmentsFromPaths: (absolutePaths) =>
    ipcRenderer.invoke('attachmentsFromPaths', absolutePaths),
  attachmentsFromBuffers: (buffers) =>
    ipcRenderer.invoke('attachmentsFromBuffers', buffers),
  hasConductorHook: (worktreePath, repoPath) =>
    ipcRenderer.invoke('hasConductorHook', worktreePath, repoPath),
  getRepoSetupInfo: (worktreePath, repoPath) =>
    ipcRenderer.invoke('getRepoSetupInfo', worktreePath, repoPath),
  getSetupLog: (threadRef) => ipcRenderer.invoke('getSetupLog', threadRef),
  getRunLog: (threadRef, scriptName) =>
    ipcRenderer.invoke('getRunLog', threadRef, scriptName),
  runSetup: (threadRef) => ipcRenderer.invoke('runSetup', threadRef),
  openExternal: (url) => ipcRenderer.invoke('openExternal', url),
  publishArtifactPreview: (id, html) =>
    ipcRenderer.invoke('artifactPreview:publish', id, html),
  clearArtifactPreview: (id) => ipcRenderer.invoke('artifactPreview:clear', id),
  mcpUiLookup: (toolName, threadId) => ipcRenderer.invoke('mcpUi:lookup', toolName, threadId),
  mcpUiCallTool: (server, tool, args, threadId) =>
    ipcRenderer.invoke('mcpUi:callTool', server, tool, args, threadId),
  mcpUiReadResource: (server, uri, threadId) =>
    ipcRenderer.invoke('mcpUi:readResource', server, uri, threadId),
  mcpUiUpdateModelContext: (threadId, text) =>
    ipcRenderer.invoke('mcpUi:updateModelContext', threadId, text),
  publishMcpUiPreview: (id, html, csp) =>
    ipcRenderer.invoke('mcpUiPreview:publish', id, html, csp),
  clearMcpUiPreview: (id) => ipcRenderer.invoke('mcpUiPreview:clear', id),
  urlPreview: {
    show: (opts) => ipcRenderer.invoke('urlPreview:show', opts),
    setBounds: (bounds) => ipcRenderer.invoke('urlPreview:setBounds', bounds),
    navigate: (url) => ipcRenderer.invoke('urlPreview:navigate', url),
    reload: () => ipcRenderer.invoke('urlPreview:reload'),
    hide: () => ipcRenderer.invoke('urlPreview:hide'),
    onNavigated: (listener) => {
      const handler = (_event: IpcRendererEvent, payload: { url: string }) =>
        listener(payload);
      ipcRenderer.on('url-preview:navigated', handler);
      return () => {
        ipcRenderer.removeListener('url-preview:navigated', handler);
      };
    },
  },
  onEvent: (listener) => listen('orchestrator:event', listener),
  onPhoneOpenFile: (listener) => {
    const handler = (
      _event: IpcRendererEvent,
      payload: {
        threadId: string;
        path: string;
        directory?: boolean;
        startLine?: number;
        endLine?: number;
      },
    ) => listener(payload);
    ipcRenderer.on('phone:open-file', handler);
    return () => {
      ipcRenderer.removeListener('phone:open-file', handler);
    };
  },
  onPhoneOpenArtifact: (listener) => {
    const handler = (
      _event: IpcRendererEvent,
      payload: { threadId: string; title: string; hint?: string },
    ) => listener(payload);
    ipcRenderer.on('phone:open-artifact', handler);
    return () => {
      ipcRenderer.removeListener('phone:open-artifact', handler);
    };
  },
  onOpenChatLink: (listener) => listen('deep-link:chat', listener),
  takeOpenChatLink: () => ipcRenderer.invoke('deep-link:take'),
  onThreadsChanged: (listener) => {
    const handler = () => listener();
    ipcRenderer.on('threads:changed', handler);
    return () => {
      ipcRenderer.removeListener('threads:changed', handler);
    };
  },
  tsserver: {
    start: (worktreePath) => ipcRenderer.invoke('tsserver:start', worktreePath),
    stop: () => ipcRenderer.invoke('tsserver:stop'),
    isRunning: () => ipcRenderer.invoke('tsserver:is-running'),
    openFile: (absPath, content) => ipcRenderer.invoke('tsserver:open-file', absPath, content),
    closeFile: (absPath) => ipcRenderer.invoke('tsserver:close-file', absPath),
    updateFile: (absPath, content) => ipcRenderer.invoke('tsserver:update-file', absPath, content),
    diagnostics: (absPath) => ipcRenderer.invoke('tsserver:diagnostics', absPath),
    onMessage: (listener) => {
      const handler = (_event: IpcRendererEvent, message: unknown) => listener(message);
      ipcRenderer.on('tsserver:message', handler);
      return () => {
        ipcRenderer.removeListener('tsserver:message', handler);
      };
    },
  },
};

contextBridge.exposeInMainWorld('sideboard', api);

contextBridge.exposeInMainWorld('sideboardUpdate', {
  onAvailable: (listener: (info: { version: string }) => void) => {
    const handler = (_event: IpcRendererEvent, info: { version: string }) => listener(info);
    ipcRenderer.on('update:available', handler);
    return () => ipcRenderer.removeListener('update:available', handler);
  },
  onReady: (listener: (info: { version: string }) => void) => {
    const handler = (_event: IpcRendererEvent, info: { version: string }) => listener(info);
    ipcRenderer.on('update:ready', handler);
    return () => ipcRenderer.removeListener('update:ready', handler);
  },
  onError: (listener: (info: { message: string }) => void) => {
    const handler = (_event: IpcRendererEvent, info: { message: string }) => listener(info);
    ipcRenderer.on('update:error', handler);
    return () => ipcRenderer.removeListener('update:error', handler);
  },
  install: () => ipcRenderer.invoke('installUpdate') as Promise<void>,
  check: () => ipcRenderer.invoke('checkForUpdates') as Promise<void>,
  getVersion: () => ipcRenderer.invoke('getAppVersion') as Promise<string>,
  onOpenSettings: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on('menu:open-settings', handler);
    return () => ipcRenderer.removeListener('menu:open-settings', handler);
  },
  onQuoteSelection: (listener: (text: string) => void) => {
    const handler = (_event: IpcRendererEvent, text: string) => {
      if (typeof text === 'string') listener(text);
    };
    ipcRenderer.on('menu:quote-selection', handler);
    return () => ipcRenderer.removeListener('menu:quote-selection', handler);
  },
  onReadAloud: (listener: (text: string) => void) => {
    const handler = (_event: IpcRendererEvent, text: string) => {
      if (typeof text === 'string') listener(text);
    };
    ipcRenderer.on('menu:read-aloud', handler);
    return () => ipcRenderer.removeListener('menu:read-aloud', handler);
  },
  onFindChat: (listener: (text: string) => void) => {
    const handler = (_event: IpcRendererEvent, text: string) => {
      listener(typeof text === 'string' ? text : '');
    };
    ipcRenderer.on('menu:find-chat', handler);
    return () => ipcRenderer.removeListener('menu:find-chat', handler);
  },
});
