import { defaultAcpHarness } from '../agents/acp-harness.js';
import { retiredHarnessSelectError } from '../agents/agent-label.js';
import { assertOrchestratorCapableAgent } from '../agents/orchestrator-capable.js';
import { isOrchestratorThread } from '../store/global-workspace.js';
import {
  isAcpHarnessId,
  isRetiredAcpHarnessId,
  isStoredAcpHarnessId,
  type Thread,
  type ThreadOptionsPatch,
} from '../types/thread.js';

/** Apply an agent or ACP-harness change. Mid-chat provider switches throw. */
export function applyThreadAgentPatch(
  thread: Thread,
  patch: ThreadOptionsPatch,
  next: Partial<Thread>,
): void {
  const agent = patch.agent ?? thread.agent;
  const kept = thread.agent === 'acp' ? thread.acpHarness : undefined;
  const asked: unknown = patch.acpHarness;
  if (agent === 'acp' && isRetiredAcpHarnessId(asked) && asked !== kept) {
    throw new Error(retiredHarnessSelectError(asked));
  }
  const harness =
    agent === 'acp'
      ? isAcpHarnessId(patch.acpHarness)
        ? patch.acpHarness
        : isStoredAcpHarnessId(kept)
          ? kept
          : defaultAcpHarness()
      : null;
  const providerChanged =
    agent !== thread.agent || (agent === 'acp' && harness !== (thread.acpHarness ?? null));
  if (providerChanged) {
    if (thread.messages.length > 0) {
      const from = thread.agent === 'acp' ? (thread.acpHarness ?? 'acp') : thread.agent;
      const to = agent === 'acp' ? harness : agent;
      throw new Error(
        `Cannot switch agent provider mid-chat (${from} → ${to}). Start a new chat tab instead.`,
      );
    }
    if (isOrchestratorThread(thread)) assertOrchestratorCapableAgent(agent);
    next.agent = agent;
    if (agent !== 'claude' && patch.model === undefined) next.model = null;
    next.sessionId = null;
  }
  if (agent === 'acp') next.acpHarness = harness;
  else if (thread.acpHarness) next.acpHarness = null;
}
