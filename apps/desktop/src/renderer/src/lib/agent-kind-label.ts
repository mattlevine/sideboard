import type { AcpHarnessId, AgentKind } from '@sideboard-ai/core';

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

/** Renderer twin of core `isAcpHarnessId` (the renderer imports core types only). */
export function isAcpHarness(value: unknown): value is AcpHarnessId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ACP_HARNESS_LABELS, value);
}

export function agentKindLabel(agent: string, acpHarness?: string | null): string {
  if (agent === 'acp' && isAcpHarness(acpHarness)) return ACP_HARNESS_LABELS[acpHarness];
  return AGENT_KIND_LABELS[agent as AgentKind] ?? agent;
}
