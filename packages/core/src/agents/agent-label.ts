/**
 * Agent display names. Pure (no Node imports): the desktop renderer loads this
 * file through the `@sideboard/agent-label` alias.
 */
import {
  isAcpHarnessId,
  isRetiredAcpHarnessId,
  type AcpHarnessId,
  type RetiredAcpHarnessId,
} from '../types/acp-harness-id.js';
import type { AgentKind } from '../types/thread.js';

export { isAcpHarnessId, isRetiredAcpHarnessId };
export { isRetiredHarnessChat } from '../types/acp-harness-id.js';

export const AGENT_KIND_LABELS: Record<AgentKind, string> = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
  // Cursor became Grok Build on 2026-11-30; the kind id stays `cursor`.
  cursor: 'Grok Build',
  brightsy: 'Brightsy',
  acp: 'ACP',
};

/** One row per ACP harness core can launch. A missing id fails typecheck. */
export const ACP_HARNESS_LABELS: Record<AcpHarnessId, string> = {
  copilot: 'Copilot CLI',
  antigravity: 'Antigravity CLI',
};

/** Names kept so old chats still say what they ran on. */
export const RETIRED_ACP_HARNESS_LABELS: Record<RetiredAcpHarnessId, string> = {
  gemini: 'Gemini CLI',
};

/** ACP harness name, or `ACP` when the id is unknown. */
export function acpHarnessLabel(id: string | null | undefined): string {
  if (isRetiredAcpHarnessId(id)) return RETIRED_ACP_HARNESS_LABELS[id];
  return isAcpHarnessId(id) ? ACP_HARNESS_LABELS[id] : AGENT_KIND_LABELS.acp;
}

/** Why a new chat, default, or switch cannot use a retired harness. */
export function retiredHarnessSelectError(id: RetiredAcpHarnessId): string {
  return `${RETIRED_ACP_HARNESS_LABELS[id]} is no longer supported in Sideboard. Choose another agent.`;
}

/** Why `--agent <name>` was refused. */
export function unknownAgentError(name: string): string {
  return isRetiredAcpHarnessId(name) ? retiredHarnessSelectError(name) : `Unknown agent: ${name}`;
}

/** Why an old chat on a retired harness cannot take another turn. */
export function retiredHarnessChatError(id: RetiredAcpHarnessId): string {
  return `${RETIRED_ACP_HARNESS_LABELS[id]} is no longer supported in Sideboard. This chat stays readable; open a new chat to continue on another agent.`;
}

/** Shown where the default agent is picked, after a retired default fell back. */
export function retiredDefaultNotice(id: RetiredAcpHarnessId, fallbackAgent: string): string {
  return `${RETIRED_ACP_HARNESS_LABELS[id]} is no longer supported, so new chats now start on ${agentKindLabel(fallbackAgent)}. Pick another default in Settings → Agents.`;
}

/** Display name for an agent kind (ACP uses its harness); unknown kinds pass through. */
export function agentKindLabel(agent: string, acpHarness?: string | null): string {
  if (agent === 'acp') return acpHarnessLabel(acpHarness);
  return AGENT_KIND_LABELS[agent as AgentKind] ?? agent;
}
