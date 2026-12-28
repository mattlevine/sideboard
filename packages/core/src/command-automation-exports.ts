/** Command automations: what the desktop app, MCP and the CLI use. */
export {
  dismissCommandReports,
  listCommandReports,
  waitingCommandReports,
  type CommandReport,
} from './store/command-reports.js';
export {
  COMMAND_PERSON_ONLY,
  commandAutomationRefusal,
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
  setCommandSealKey,
  type CommandDraft,
} from './store/command-definition.js';
export {
  commandProposalsPath,
  listCommandProposals,
  removeCommandProposal,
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
export type { CommandAutomationApi, CommandAutomationView, CommandSaveResult } from './ipc/command-types.js';
