/** The composer's agent and effort choices, and the labels its chips show. */
import type { AcpHarness } from './agent-icons';
import type { AgentId, ComposerOptions, Effort } from './chat-ui';

export const AGENTS: Array<{ key: string; id: AgentId; label: string; acpHarness?: AcpHarness }> = [
  { key: 'claude', id: 'claude', label: 'Claude' },
  { key: 'codex', id: 'codex', label: 'Codex' },
  { key: 'opencode', id: 'opencode', label: 'OpenCode' },
  { key: 'cursor', id: 'cursor', label: 'Grok Build' },
  { key: 'brightsy', id: 'brightsy', label: 'Brightsy' },
  { key: 'gemini', id: 'acp', label: 'Gemini CLI', acpHarness: 'gemini' },
  { key: 'copilot', id: 'acp', label: 'Copilot CLI', acpHarness: 'copilot' },
  { key: 'antigravity', id: 'acp', label: 'Antigravity CLI', acpHarness: 'antigravity' },
];

export const EFFORTS: Array<{ id: Effort; label: string }> = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra' },
  { id: 'max', label: 'Max' },
];

export function effortLabel(effort: Effort): string {
  return EFFORTS.find((row) => row.id === effort)?.label ?? effort;
}

export function modelLabel(options: ComposerOptions, models: Array<{ id: string; label: string }>): string {
  if (!options.model || options.model === 'default') return 'Auto';
  return models.find((row) => row.id === options.model)?.label ?? options.model;
}
