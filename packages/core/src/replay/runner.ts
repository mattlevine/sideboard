import { runReplayCheck } from './check.js';
import { summarizeReplay, usageTokens } from './record.js';
import { DEFAULT_CHECK_TIMEOUT_S, type ReplayTask } from './task.js';
import { guardReplayStoreSettings, type ReplayHost } from './isolate.js';
import type { PromptBudgetTotal, ReplayResult, ReplayRunFile, ReplayTurn } from './types.js';

/**
 * Opens a workspace at the task's base commit, sends the prompt, and resolves
 * when that turn (and workspace setup) is done. The real one drives the
 * Orchestrator (`orchestrator-harness.ts`); tests pass a fake.
 */
export interface ReplayHarness {
  runTurn(input: {
    task: ReplayTask;
    agent: string;
    repoPath: string;
    timeoutMs: number;
  }): Promise<ReplayTurn>;
}

export interface RunReplayOptions {
  tasks: ReplayTask[];
  agents: string[];
  /** Passes over every task × agent; default 1. */
  repeat?: number;
  repoPath: string;
  harness: ReplayHarness;
  /**
   * Where the turns run (`isolateReplayStore`); saved in the run file. Its
   * store's settings files are restored around every turn.
   */
  host?: ReplayHost;
  /** Absolute `replay/` folder; checks see it as `SIDEBOARD_REPLAY_DIR`. */
  replayDir: string;
  sideboard: ReplayRunFile['sideboard'];
  /** Injected prompt words, or why they were not measured. */
  budget: { total: PromptBudgetTotal | null; error?: string };
  /** Called after each task × agent, in order. */
  onResult?: (result: ReplayResult) => void;
  onProgress?: (line: string) => void;
  now?: () => Date;
}

/**
 * Every task × agent, one after another (they share quota, and a check may
 * run a test suite), `repeat` times. Each pass covers every pair before the
 * next starts, so a slow hour or a quota blip lands on all of them rather
 * than on one pair's runs. A failure in one run is recorded and the run goes on.
 */
export async function runReplay(opts: RunReplayOptions): Promise<ReplayRunFile> {
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const results: ReplayResult[] = [];
  const promptWords = opts.budget.total?.totalWords ?? null;
  const repeat = opts.repeat ?? 1;
  if (!Number.isInteger(repeat) || repeat < 1) {
    throw new Error(`repeat must be a whole number ≥ 1, got ${repeat}`);
  }
  // Taken before the first turn: what every turn's agent should start with.
  const guard = opts.host ? guardReplayStoreSettings(opts.host.appData) : null;

  for (let run = 1; run <= repeat; run++) {
    for (const task of opts.tasks) {
      for (const agent of opts.agents) {
        const label = `${task.id} × ${agent}${repeat > 1 ? ` (run ${run}/${repeat})` : ''}`;
        opts.onProgress?.(`${label}: starting at ${task.baseCommit.slice(0, 10)}`);
        const started = Date.now();
        let turn: ReplayTurn | null = null;
        let error: string | null = null;
        // Also undoes writes from the previous run's check, which inherits the store too.
        guard?.restore();
        try {
          turn = await opts.harness.runTurn({
            task,
            agent,
            repoPath: opts.repoPath,
            timeoutMs: task.timeout * 1000,
          });
          error = turn.error;
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }
        const wallMs = turn?.wallMs ?? Date.now() - started;
        const storeRestored = guard?.restore() ?? [];
        if (storeRestored.length) {
          opts.onProgress?.(`${label}: the agent's commands changed the replay store's ${storeRestored.join(', ')}; restored`);
        }

        let check: ReplayResult['check'] = null;
        if (turn?.worktreePath) {
          opts.onProgress?.(`${label}: turn ${turn.status}; running check`);
          check = await runReplayCheck({
            command: task.check,
            cwd: turn.worktreePath,
            timeoutMs: (task.checkTimeout ?? DEFAULT_CHECK_TIMEOUT_S) * 1000,
            env: { SIDEBOARD_REPLAY_DIR: opts.replayDir, SIDEBOARD_REPLAY_TASK: task.id },
          });
        }

        const result: ReplayResult = {
          task: task.id,
          kind: task.kind,
          baseCommit: task.baseCommit,
          agent,
          run,
          inProcess: turn?.startedHere ?? false,
          model: turn?.model ?? null,
          // A timed-out or errored turn can still leave a passing tree; the
          // check is the verdict, and `error` says what went wrong.
          pass: check?.pass ?? false,
          costUsd: turn?.usage?.costUsd ?? null,
          tokens: usageTokens(turn?.usage),
          turns: turn?.turns ?? 0,
          toolCalls: turn?.toolCalls ?? 0,
          wallMs,
          promptWords,
          status: turn?.status ?? 'error',
          error,
          ...(storeRestored.length ? { storeRestored } : {}),
          check,
          threadId: turn?.threadId ?? null,
          worktreePath: turn?.worktreePath ?? null,
          branchName: turn?.branchName ?? null,
        };
        results.push(result);
        opts.onResult?.(result);
      }
    }
  }

  return {
    version: 1,
    startedAt,
    finishedAt: now().toISOString(),
    repoPath: opts.repoPath,
    sideboard: opts.sideboard,
    promptBudget: opts.budget.total,
    ...(opts.budget.error ? { promptBudgetError: opts.budget.error } : {}),
    host: opts.host,
    repeat,
    agents: opts.agents,
    tasks: opts.tasks.map((t) => t.id),
    results,
    summary: summarizeReplay(results),
  };
}
