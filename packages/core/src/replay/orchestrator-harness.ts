import type { Orchestrator } from '../orchestrator/orchestrator.js';
import { isAcpHarnessId, type AcpHarnessId } from '../types/acp-harness-id.js';
import type { AgentKind, Thread } from '../types/thread.js';
import { countAgentWork } from './record.js';
import type { ReplayHarness } from './runner.js';
import type { ReplayTurn } from './types.js';

const NATIVE_AGENTS: readonly AgentKind[] = ['claude', 'codex', 'opencode', 'brightsy', 'cursor'];

/** `claude`, `codex`, … or an ACP harness id (`gemini`, `copilot`, `antigravity`). */
export function replayAgentSpec(raw: string): { agent: AgentKind; acpHarness?: AcpHarnessId } {
  const name = raw.trim();
  if (isAcpHarnessId(name)) return { agent: 'acp', acpHarness: name };
  if ((NATIVE_AGENTS as readonly string[]).includes(name)) return { agent: name as AgentKind };
  throw new Error(
    `Unknown replay agent: ${raw}. Use ${[...NATIVE_AGENTS, 'gemini', 'copilot', 'antigravity'].join(', ')}.`,
  );
}

const ENDED = new Set(['error', 'stopped', 'broken']);

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

type TurnOrch = Pick<
  Orchestrator,
  'createThread' | 'getThread' | 'getTurnResult' | 'getThreadUsage' | 'getSetupLog' | 'stop'
>;

/**
 * The first prompt is sent in the background after create, so "not running"
 * right after create is not "done". Done = not running and either an agent
 * reply after the last user message, or an ended status / error.
 */
export function replayTurnSettled(thread: Thread, stillRunning: boolean): boolean {
  if (stillRunning) return false;
  if (ENDED.has(thread.status) || thread.lastError) return true;
  const lastUser = thread.messages.map((m) => m.role).lastIndexOf('user');
  return lastUser >= 0 && thread.messages.slice(lastUser + 1).some((m) => m.role === 'agent');
}

/**
 * Real harness: the same Orchestrator path as `sideboard new` / best-of-n.
 * A workspace is created from the task's base commit (a branch source with a
 * sha), the task prompt is its first prompt, and setup (`pnpm install`) runs
 * alongside. Resolves once the turn and setup are both done. Never spawns a
 * harness CLI itself.
 */
export function createOrchestratorReplayHarness(
  orch: TurnOrch,
  opts?: { pollMs?: number; setupTimeoutMs?: number; tags?: string[] },
): ReplayHarness {
  const pollMs = opts?.pollMs ?? 2000;
  const setupTimeoutMs = opts?.setupTimeoutMs ?? 15 * 60_000;
  return {
    async runTurn({ task, agent, repoPath, timeoutMs }): Promise<ReplayTurn> {
      const spec = replayAgentSpec(agent);
      const started = Date.now();
      const created = await orch.createThread({
        sourceType: 'branch',
        sourceRef: task.baseCommit,
        agent: spec.agent,
        ...(spec.acpHarness ? { acpHarness: spec.acpHarness } : {}),
        repoPath,
        title: `replay: ${task.id} (${agent})`,
        prompt: task.prompt,
        reuseExisting: false,
        tags: opts?.tags ?? ['replay'],
      });
      const id = created.id;
      const current = (): Thread => orch.getThread(id) ?? created;

      let error: string | null = null;
      for (;;) {
        const thread = current();
        if (replayTurnSettled(thread, orch.getTurnResult(id).stillRunning)) break;
        if (Date.now() - started > timeoutMs) {
          error = `turn timed out after ${Math.round(timeoutMs / 1000)}s`;
          try {
            orch.stop(id);
          } catch {
            // already stopped
          }
          break;
        }
        await sleep(pollMs);
      }
      const wallMs = Date.now() - started;

      // The check needs dependencies; setup may still be installing.
      const setupDeadline = Date.now() + setupTimeoutMs;
      let setup = orch.getSetupLog(id);
      while (setup.running && Date.now() < setupDeadline) {
        await sleep(pollMs);
        setup = orch.getSetupLog(id);
      }
      if (setup.running) error ??= 'workspace setup still running at the setup timeout';
      else if (setup.exitCode !== null && setup.exitCode !== 0) {
        error ??= `workspace setup exited ${setup.exitCode}`;
      }

      const thread = current();
      if (!error && ENDED.has(thread.status)) {
        error = thread.lastError?.trim() || `turn ended ${thread.status}`;
      }
      const work = countAgentWork(thread.messages);
      return {
        threadId: id,
        worktreePath: thread.worktreePath,
        branchName: thread.branchName,
        model: thread.model ?? null,
        status: thread.status,
        usage: orch.getThreadUsage(id).usage,
        turns: work.turns,
        toolCalls: work.toolCalls,
        wallMs,
        error,
      };
    },
  };
}
