import type { AgentKind } from '../types/thread.js';
import { acpHarnessLabel } from './acp-harness.js';

/** Core twin of the renderer's `AGENT_KIND_LABELS` (the renderer imports core types only). */
export const AGENT_KIND_LABELS: Record<AgentKind, string> = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
  // Cursor became Grok Build on 2026-11-30; the kind id stays `cursor`.
  cursor: 'Grok Build',
  brightsy: 'Brightsy',
  acp: 'ACP',
};

/** Display name for an agent kind; ACP uses its harness label. */
export function agentKindLabel(agent: AgentKind, acpHarness?: string | null): string {
  return agent === 'acp' ? acpHarnessLabel(acpHarness) : AGENT_KIND_LABELS[agent];
}
