import type { AgentKind } from '../types/thread.js';
import { acpAdapter } from './acp.js';
import { brightsyAdapter } from './brightsy.js';
import { claudeAdapter } from './claude.js';
import { codexAdapter } from './codex.js';
import { cursorAdapter } from './cursor.js';
import { opencodeAdapter } from './opencode.js';
import type { AgentAdapter } from './types.js';

export * from './types.js';
export {
  brightsyAdapter,
  listBrightsyChatTargets,
} from './brightsy.js';
export {
  decodeBrightsyTarget,
  encodeBrightsyTarget,
} from './brightsy-targets.js';
export type {
  BrightsyChatTarget,
  BrightsyChatTargets,
  BrightsyTeamTargets,
} from './brightsy-targets.js';
export {
  claudeAdapter,
  mcpStatusThinkingFromClaudeInit,
} from './claude.js';
export { codexAdapter, listCodexModels } from './codex.js';
export { cursorAdapter } from './cursor.js';
export { acpAdapter, acpRunnerPath, acpHarnessDisplayName } from './acp.js';
export {
  ACP_HARNESSES,
  ACP_HARNESS_IDS,
  acpHarnessLabel,
  acpHarnessLooksAuthenticated,
  acpHarnessStatus,
  agentSupportsAttach,
  defaultAcpHarness,
  detectAcpHarness,
  detectAcpHarnesses,
  isAcpHarnessId,
  resolveAcpHarnessCommand,
} from './acp-harness.js';
export {
  RETIRED_ACP_HARNESS_LABELS,
  retiredDefaultNotice,
  retiredHarnessChatError,
  retiredHarnessSelectError,
  unknownAgentError,
} from './agent-label.js';
export type { AcpHarnessSpec } from './acp-harness.js';
export {
  cursorSdkMessageToEvents,
  parseCursorRunnerLine,
  preferredCursorCostCents,
  turnCostUsdFromCursorUsage,
} from './cursor-events.js';
export type {
  CursorSdkStreamMessage,
  CursorTurnRequest,
  CursorAgentUsageSnapshot,
  CursorUsageCost,
} from './cursor-events.js';
export {
  isCursorApiKeyConfigured,
  isCursorAutoModel,
  listCursorModels,
  resolveCursorModelId,
} from './cursor.js';
export type { AgentModelInfo, CursorModelInfo } from './model-info.js';
export { opencodeAdapter, listOpencodeModels } from './opencode.js';
export { listModelsForAgent, CLAUDE_MODEL_CATALOG } from './list-models.js';
export type { AgentModelCatalog } from './list-models.js';
export {
  isSessionQuotaLimit,
  parseSessionQuotaResetAt,
  resolveQuotaFallbackAgent,
} from './session-quota.js';
export {
  parseClaudeUsagePayload,
  formatClaudeUsageTooltip,
  formatClaudeUsageReset,
  formatClaudeUsageResetClock,
  formatClaudeUsageFetchedAt,
  formatClaudeExtraUsageDetail,
  formatClaudeUsageCompact,
  hottestClaudeWindow,
  claudeUsageOverLimitWindows,
  formatClaudeUsageOverLimitConfirm,
  formatClaudeUsageOverLimitWait,
} from './claude-usage.js';
export type {
  ClaudePlanUsage,
  ClaudeUsageWindow,
  ClaudeUsageWindowId,
  ClaudeExtraUsage,
} from './claude-usage.js';
export { getClaudePlanUsage } from './claude-usage-client.js';
export {
  ORCHESTRATOR_AGENT_KINDS,
  isOrchestratorCapableAgent,
  assertOrchestratorCapableAgent,
  coerceOrchestratorAgent,
} from './orchestrator-capable.js';
export type { OrchestratorAgentKind } from './orchestrator-capable.js';
export {
  ensureAgentPath,
  enrichPathWithNpmGlobalBin,
  npmGlobalPrefix,
  npmGlobalNodeModules,
  conductorBundledBinDir,
  isConductorBundledCli,
  resolveCommandBinarySync,
  withExportedPath,
  posixShellSingleQuote,
} from './path.js';
export {
  CURSOR_SDK_INSTALL_HINT,
  isCursorSdkInstalled,
  resolveCursorSdkRoot,
} from './cursor-sdk-resolve.js';
export {
  getAgentSetupInfo,
  listAgentSetupInfo,
  installAgent,
  installNpmGlobalPackage,
  loginAgent,
  loginManagedAccount,
  openInSystemTerminal,
  prepareTerminalCommand,
  resolveLoginCommand,
  whichOnPath,
} from './install.js';
export type { AgentSetupInfo, AgentSetupKind, AgentSetupActionResult } from './install.js';
export { getCliVersions, invalidateInstalledCliVersions, cliUpdateLabel } from './cli-update.js';
export type { CliUpdateId, CliVersionRow, CliVersionsSnapshot, ClaudeAutoUpdateBlock } from './cli-update.js';

const adapters: Record<AgentKind, AgentAdapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  opencode: opencodeAdapter,
  brightsy: brightsyAdapter,
  cursor: cursorAdapter,
  acp: acpAdapter,
};

export function getAdapter(kind: AgentKind): AgentAdapter {
  return adapters[kind];
}

export function allAdapters(): AgentAdapter[] {
  return Object.values(adapters);
}
