import { runReplayCheck } from './check.js';
import { usageTokens } from './record.js';
import { DEFAULT_CHECK_TIMEOUT_S, type ReplayTask } from './task.js';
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
  repoPath: string;
  harness: ReplayHarness;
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
 * run a test suite). A failure in one pair is recorded and the run goes on.
 */
export async function runReplay(opts: RunReplayOptions): Promise<ReplayRunFile> {
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const results: ReplayResult[] = [];
  const promptWords = opts.budget.total?.totalWords ?? null;

  for (const task of opts.tasks) {
    for (const agent of opts.agents) {
      opts.onProgress?.(`${task.id} × ${agent}: starting at ${task.baseCommit.slice(0, 10)}`);
      const started = Date.now();
      let turn: ReplayTurn | null = null;
      let error: string | null = null;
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

      let check: ReplayResult['check'] = null;
      if (turn?.worktreePath) {
        opts.onProgress?.(`${task.id} × ${agent}: turn ${turn.status}; running check`);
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
        check,
        threadId: turn?.threadId ?? null,
        worktreePath: turn?.worktreePath ?? null,
        branchName: turn?.branchName ?? null,
      };
      results.push(result);
      opts.onResult?.(result);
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
    agents: opts.agents,
    tasks: opts.tasks.map((t) => t.id),
    results,
  };
}
