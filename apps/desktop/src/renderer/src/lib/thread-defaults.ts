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

/**
 * Shown when Settings → Agents cannot be read. The loaders reject with it
 * instead of guessing an agent, so nothing starts on the wrong agent or with
 * more autonomy than the person set.
 */
export const DEFAULTS_LOAD_ERROR = "Couldn't load your default agent from Settings → Agents.";

async function readAppSettings(): Promise<Pick<PublicAppSettings, 'defaults'>> {
  try {
    return await window.sideboard.getAppSettings();
  } catch (err) {
    throw new Error(DEFAULTS_LOAD_ERROR, { cause: err });
  }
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

/** App defaults for Create / new chat tabs (Settings → Agents). Rejects with {@link DEFAULTS_LOAD_ERROR}. */
export async function loadThreadDefaults(): Promise<ThreadDefaults> {
  return threadDefaultsFromSettings(await readAppSettings());
}

/** Settings → Default orchestrator (else account defaults). Rejects with {@link DEFAULTS_LOAD_ERROR}. */
export async function loadOrchestratorDefaults(): Promise<ThreadDefaults> {
  return orchestratorDefaultsFromSettings(await readAppSettings());
}
