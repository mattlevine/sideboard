/**
 * Agent display names. Pure (no Node imports): the desktop renderer loads this
 * file through the `@sideboard/agent-label` alias.
 */
import { isAcpHarnessId, type AcpHarnessId } from '../types/acp-harness-id.js';
import type { AgentKind } from '../types/thread.js';

export { isAcpHarnessId };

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
  gemini: 'Gemini CLI',
  copilot: 'Copilot CLI',
  antigravity: 'Antigravity CLI',
};

/** ACP harness name, or `ACP` when the id is unknown. */
export function acpHarnessLabel(id: string | null | undefined): string {
  return isAcpHarnessId(id) ? ACP_HARNESS_LABELS[id] : AGENT_KIND_LABELS.acp;
}

/** Display name for an agent kind (ACP uses its harness); unknown kinds pass through. */
export function agentKindLabel(agent: string, acpHarness?: string | null): string {
  if (agent === 'acp') return acpHarnessLabel(acpHarness);
  return AGENT_KIND_LABELS[agent as AgentKind] ?? agent;
}
