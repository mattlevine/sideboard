import type { Orchestrator } from '../orchestrator/orchestrator.js';
import {
  ACP_HARNESS_ID_VALUES,
  isAcpHarnessId,
  type AcpHarnessId,
} from '../types/acp-harness-id.js';
import type { AgentKind, Thread } from '../types/thread.js';
import { countAgentWork } from './record.js';
import type { ReplayHarness } from './runner.js';
import type { ReplayTurn } from './types.js';

const NATIVE_AGENTS = ['claude', 'codex', 'opencode', 'brightsy', 'cursor'] as const;
/** Every name `--agents` accepts. */
export const REPLAY_AGENT_NAMES: readonly string[] = [...NATIVE_AGENTS, ...ACP_HARNESS_ID_VALUES];

/** `claude`, `codex`, … or an ACP harness id (`gemini`, `copilot`, `antigravity`). */
export function replayAgentSpec(name: string): { agent: AgentKind; acpHarness?: AcpHarnessId } {
  if (isAcpHarnessId(name)) return { agent: 'acp', acpHarness: name };
  if ((NATIVE_AGENTS as readonly string[]).includes(name)) return { agent: name as AgentKind };
  throw new Error(`Unknown replay agent: ${name}. Use ${REPLAY_AGENT_NAMES.join(', ')}.`);
}

const ENDED = new Set(['error', 'stopped', 'broken']);
const SETUP_POLL_MS = 2000;
const SETUP_TIMEOUT_MS = 15 * 60_000;
/**
 * `turn_finished` fires before Sideboard queues its automatic continue (a job
 * nudge on a clean exit; a crash continue after the quota-failover check on a
 * failed one). Wait this long after each turn before deciding the chat is done.
 */
const CONTINUE_GRACE_MS = 2000;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

type TurnOrch = Pick<
  Orchestrator,
  | 'createThread'
  | 'send'
  | 'waitForTurn'
  | 'getThread'
  | 'getTurnResult'
  | 'getThreadUsage'
  | 'getSetupLog'
  | 'stop'
  | 'on'
>;

/**
 * Real harness: the same Orchestrator path as `sideboard new` + `sideboard
 * send`. A workspace is created from the task's base commit (a branch source
 * with a sha), setup (`pnpm install`) starts in the background, the prompt is
 * sent, and the harness waits for that turn and then for setup. It never
 * spawns a harness CLI itself.
 */
export function createOrchestratorReplayHarness(
  orch: TurnOrch,
  opts?: { setupPollMs?: number; continueGraceMs?: number },
): ReplayHarness {
  const setupPollMs = opts?.setupPollMs ?? SETUP_POLL_MS;
  const continueGraceMs = opts?.continueGraceMs ?? CONTINUE_GRACE_MS;
  return {
    async runTurn({ task, agent, repoPath, timeoutMs }): Promise<ReplayTurn> {
      const spec = replayAgentSpec(agent);
      const started = Date.now();
      // The marker that this process ran the turn: the Orchestrator emits
      // `turn_started` only where it spawns the agent. A desktop app that
      // adopted the queued turn would leave this at zero.
      const startedHere = new Map<string, number>();
      const unsubscribe = orch.on((event) => {
        if (event.type === 'turn_started') {
          startedHere.set(event.threadId, (startedHere.get(event.threadId) ?? 0) + 1);
        }
      });
      try {
        const { id } = await orch.createThread({
          sourceType: 'branch',
          sourceRef: task.baseCommit,
          agent: spec.agent,
          ...(spec.acpHarness ? { acpHarness: spec.acpHarness } : {}),
          repoPath,
          title: `replay: ${task.id} (${agent})`,
          reuseExisting: false,
          tags: ['replay'],
        });

        const deadline = started + timeoutMs;
        let error: string | null = null;
        try {
          await orch.send(id, task.prompt);
          // Wait through every automatic continue until the chat is quiet or
          // the deadline passes; a continue's cost and turns count too.
          for (;;) {
            const left = deadline - Date.now();
            if (left > 0) await orch.waitForTurn(id, left, { resolveIfStillRunning: true });
            await sleep(continueGraceMs);
            if (!orch.getTurnResult(id).stillRunning) break;
            if (Date.now() >= deadline) {
              error = `turn timed out after ${Math.round(timeoutMs / 1000)}s`;
              orch.stop(id);
              break;
            }
          }
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }
        const wallMs = Date.now() - started;

        // The check needs dependencies; setup may still be installing.
        const setupDeadline = Date.now() + SETUP_TIMEOUT_MS;
        let setup = orch.getSetupLog(id);
        while (setup.running && Date.now() < setupDeadline) {
          await sleep(setupPollMs);
          setup = orch.getSetupLog(id);
        }
        if (setup.running) error ??= 'workspace setup still running at the setup timeout';
        else if (setup.exitCode !== null && setup.exitCode !== 0) {
          error ??= `workspace setup exited ${setup.exitCode}`;
        }

        const thread = orch.getThread(id) as Thread;
        if (!error && ENDED.has(thread.status)) {
          error = thread.lastError?.trim() || `turn ended ${thread.status}`;
        }
        const turnsStartedHere = startedHere.get(id) ?? 0;
        if (!error && turnsStartedHere === 0) {
          error = 'the turn ran in another Sideboard process, not this replay, so it measured that build';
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
          turnsStartedHere,
          error,
        };
      } finally {
        unsubscribe();
      }
    },
  };
}
