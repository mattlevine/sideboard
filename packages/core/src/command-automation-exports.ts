/** Command automations: what the desktop app, MCP and the CLI use. */
export {
  commandReportsChangedPath,
  dismissCommandReports,
  listCommandReports,
  waitingCommandReports,
  type CommandReport,
} from './store/command-reports.js';
export { listPreviousKinds, removePreviousVersion } from './store/command-versions.js';
export { commandRunRequestsPath, requestCommandRun } from './store/command-run-requests.js';
export { promptAutomation } from './store/schedule-command.js';
export { keepCommandKeys } from './store/command-keys.js';
export {
  commitRestore,
  dropDuplicateAutomations,
  prepareRestore,
  type PreparedRestore,
} from './orchestrator/command-restore.js';
export {
  commandAutomationsPath,
  getCommandAutomation,
  hasEnabledCommandAutomations,
  listCommandAutomations,
  setCommandEnabled,
  type CommandAutomation,
} from './store/command-automations.js';
export {
  COMMAND_TIMEOUT_DEFAULT_MINUTES,
  COMMAND_TIMEOUT_MAX_MINUTES,
  commandSealProblem,
  setCommandSealKey,
  setCommandSealProblem,
  type CommandDraft,
} from './store/command-definition.js';
export {
  automationFields,
  COMMAND_PROPOSED_HINT,
  commandProposalsPath,
  describeCommandChanges,
  listCommandProposals,
  proposeCommandAutomation,
  proposeCommandChange,
  proposeCommandDelete,
  removeCommandProposal,
  type CommandChanges,
  type CommandProposal,
} from './store/command-proposals.js';
export {
  armCommandAutomations,
  commandBlocked,
  commandChatGone,
  commitCommandAutomation,
  deleteCommandAutomation,
  fireCommandAutomation,
  isCommandRunning,
  onCommandRunsChanged,
  prepareCommandAutomation,
  stopCommandRuns,
  type PreparedCommand,
} from './orchestrator/command-runner.js';
export { cutMiddle } from './orchestrator/command-outbox.js';
export { withCloudRuns, type HistoryRun } from './store/cloud-alerts.js';
export type {
  CommandAutomationApi,
  CommandAutomationView,
  CommandProposalView,
  CommandSaveResult,
} from './ipc/command-types.js';
export { setCloudAutomationSource, type CloudAutomationSource } from './cloud/automation/mac-wiring.js';
export { macZone, zonedGrant, zonedWhen } from './cloud/automation/schedule-zone.js';
