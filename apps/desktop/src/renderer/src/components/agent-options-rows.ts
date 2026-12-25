import type {
  AcpHarnessId,
  AgentKind,
  Autonomy,
  StoredAcpHarnessId,
  ThinkingEffort,
} from '@sideboard-ai/core';
import { isAcpHarness, isRetiredAcpHarness } from '../lib/agent-kind-label';

export interface AgentOptionsValue {
  agent: AgentKind;
  /** Which ACP harness (Copilot or Antigravity CLI) when agent is acp. Null for every other agent. */
  acpHarness?: AcpHarnessId | null;
  model: string | null;
  autonomy: Autonomy;
  effort: ThinkingEffort;
  fast: boolean;
}

/** What the picker opens on: a chat may still name a retired harness. */
export type AgentOptionsSeed = Omit<AgentOptionsValue, 'acpHarness'> & {
  acpHarness?: StoredAcpHarnessId | null;
};

export type AgentOptionRow = {
  key: string;
  id: AgentKind;
  acpHarness?: AcpHarnessId;
  label: string;
};

export const AGENT_OPTION_ROWS: AgentOptionRow[] = [
  { key: 'claude', id: 'claude', label: 'Claude' },
  { key: 'codex', id: 'codex', label: 'Codex' },
  { key: 'opencode', id: 'opencode', label: 'OpenCode' },
  { key: 'cursor', id: 'cursor', label: 'Grok Build' },
  { key: 'brightsy', id: 'brightsy', label: 'Brightsy' },
  { key: 'copilot', id: 'acp', acpHarness: 'copilot', label: 'Copilot CLI' },
  { key: 'antigravity', id: 'acp', acpHarness: 'antigravity', label: 'Antigravity CLI' },
];

export function pickerAcpHarness(
  agent: AgentKind,
  harness: StoredAcpHarnessId | null | undefined,
): AcpHarnessId | null {
  if (agent !== 'acp') return null;
  // A chat on a retired harness selects no row: it cannot be picked again.
  if (isRetiredAcpHarness(harness)) return null;
  return isAcpHarness(harness) ? harness : 'copilot';
}

export function agentRowSelected(
  agent: AgentKind,
  harness: AcpHarnessId | null,
  row: AgentOptionRow,
): boolean {
  return agent === row.id && (row.id !== 'acp' || harness === row.acpHarness);
}

export function stampAgentOptions(
  agent: AgentKind,
  model: string | null,
  autonomy: Autonomy,
  effort: ThinkingEffort,
  fast: boolean,
  harness: AcpHarnessId | null,
): AgentOptionsValue {
  return {
    agent,
    model,
    autonomy,
    effort,
    fast,
    acpHarness: agent === 'acp' ? harness : null,
  };
}
