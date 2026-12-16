import { getAdapter, allAdapters, ensureAgentPath, enrichPathWithNpmGlobalBin } from '../agents/index.js';
import { defaultAcpHarness, detectAcpHarness, detectAcpHarnesses } from '../agents/acp-harness.js';
import type { AcpHarnessId, AgentKind, AgentStatus } from '../types/thread.js';

export async function detectAgents(): Promise<AgentStatus[]> {
  ensureAgentPath();
  enrichPathWithNpmGlobalBin();
  const adapters = allAdapters().filter((adapter) => adapter.kind !== 'acp');
  const rows = await Promise.all(adapters.map((adapter) => adapter.detect()));
  return [...rows, ...(await detectAcpHarnesses())];
}

/**
 * Verify one agent is installed/authenticated.
 * Only probes that agent — never runs every detector. Nested `codex mcp list`
 * / `codex login status` while a parent `codex exec` holds ~/.codex SQLite locks
 * can block create_workspace MCP forever.
 */
const REQUIRE_AGENT_TIMEOUT_MS = 8_000;

/** One agent's install and sign-in status, bounded by the same timeout. Throws only on timeout. */
export async function detectAgent(
  agent: AgentKind,
  opts?: { acpHarness?: AcpHarnessId },
): Promise<AgentStatus> {
  ensureAgentPath();
  enrichPathWithNpmGlobalBin();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      agent === 'acp'
        ? detectAcpHarness(opts?.acpHarness ?? defaultAcpHarness())
        : getAdapter(agent).detect(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${agent} detect timed out after ${REQUIRE_AGENT_TIMEOUT_MS / 1000}s`));
        }, REQUIRE_AGENT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Why an agent cannot run: not installed and signed out read differently, since the fixes differ. */
export function agentUnavailableMessage(agent: AgentKind, status: Pick<AgentStatus, 'installed' | 'authenticated' | 'reason'>): string | null {
  if (!status.installed) return status.reason ?? `${agent} is not installed`;
  if (!status.authenticated) return status.reason ?? `${agent} is installed but signed out`;
  return null;
}

export async function requireAgent(
  agent: AgentKind,
  opts?: { requireLinear?: boolean; acpHarness?: AcpHarnessId },
): Promise<AgentStatus> {
  const status = await detectAgent(agent, opts);
  const unavailable = agentUnavailableMessage(agent, status);
  if (unavailable) throw new Error(unavailable);
  if (opts?.requireLinear && !status.linearMcp) {
    throw new Error(
      `${agent} has no Linear MCP server configured — ticket sources require it`,
    );
  }
  return status;
}
