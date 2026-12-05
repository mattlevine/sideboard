import type {
  AcpHarnessId,
  AgentKind,
  Autonomy,
  PublicAppSettings,
  ThinkingEffort,
} from '@sideboard-ai/core';
import { ORCHESTRATOR_AGENT_KINDS } from '@sideboard/orchestrator-capable';
import { parseThinkingEffort } from '../components/ThinkingEffortChip';
import { isAcpHarness } from './agent-kind-label';

export type ThreadDefaults = {
  agent: AgentKind;
  acpHarness?: AcpHarnessId;
  model: string | null;
  effort: ThinkingEffort;
  /** Cursor Fast speed tier (account / orchestrator defaults). */
  fast: boolean;
  /** Full autonomy unless Settings stores Default permissions. */
  autonomy: Autonomy;
};

function autonomyFrom(value: unknown, fallback: Autonomy = 'full'): Autonomy {
  return value === 'default' || value === 'full' ? value : fallback;
}

function fallbackDefaults(): ThreadDefaults {
  return { agent: 'claude', model: null, effort: 'high', fast: false, autonomy: 'full' };
}

function coerceOrchestratorAgent(agent: AgentKind): AgentKind {
  return (ORCHESTRATOR_AGENT_KINDS as readonly string[]).includes(agent)
    ? agent
    : 'claude';
}

/** App defaults for Create / new chat tabs (Settings → Agents). */
export function threadDefaultsFromSettings(
  settings: Pick<PublicAppSettings, 'defaults'>,
): ThreadDefaults {
  const harness = settings.defaults?.acpHarness;
  return {
    agent: settings.defaults?.agent ?? 'claude',
    ...(isAcpHarness(harness) ? { acpHarness: harness } : {}),
    model: settings.defaults?.model?.trim() || null,
    effort: parseThinkingEffort(settings.defaults?.effort),
    fast: settings.defaults?.fast === true,
    autonomy: autonomyFrom(settings.defaults?.autonomy),
  };
}

/**
 * Defaults for Global / Slack / cloud orchestrator chats.
 * Unset orchestrator settings inherit account defaults (agent coerced).
 * When `defaults.orchestrator` is present, omitted model means Auto.
 */
export function orchestratorDefaultsFromSettings(
  settings: Pick<PublicAppSettings, 'defaults'>,
): ThreadDefaults {
  const account = threadDefaultsFromSettings(settings);
  const orch = settings.defaults?.orchestrator;
  const agent = coerceOrchestratorAgent(orch?.agent ?? account.agent);
  let model = orch ? orch.model?.trim() || null : account.model;
  if (model && agent !== 'cursor' && /^(default|auto)$/i.test(model.trim())) {
    model = null;
  }
  return {
    agent,
    model,
    effort: orch?.effort ? parseThinkingEffort(orch.effort) : account.effort,
    fast: orch?.fast === undefined ? account.fast : orch.fast === true,
    autonomy: autonomyFrom(orch?.autonomy, account.autonomy),
  };
}

/** App defaults for Create / new chat tabs (Settings → Agents). */
export async function loadThreadDefaults(): Promise<ThreadDefaults> {
  try {
    return threadDefaultsFromSettings(await window.sideboard.getAppSettings());
  } catch {
    return fallbackDefaults();
  }
}

/** Settings → Default orchestrator (else account defaults). */
export async function loadOrchestratorDefaults(): Promise<ThreadDefaults> {
  try {
    return orchestratorDefaultsFromSettings(await window.sideboard.getAppSettings());
  } catch {
    return fallbackDefaults();
  }
}
