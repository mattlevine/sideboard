import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import chalk from 'chalk';
import type { Command } from 'commander';
import {
  REPLAY_AGENT_NAMES,
  REPLAY_TASKS_DIR,
  createOrchestratorReplayHarness,
  formatReplayTable,
  getOrchestrator,
  git,
  loadReplayTasks,
  parsePromptBudgetTable,
  replayAgentSpec,
  resolveRepoRoot,
  run,
  runReplay,
  selectReplayTasks,
  writeReplayRun,
  type PromptBudgetTotal,
  type ReplayRunFile,
} from '@sideboard-ai/core';

/**
 * The Sideboard source checkout this CLI runs from (`packages/cli/{src,dist}`
 * → repo root), when it is one. An installed CLI has no budget script.
 */
function sideboardSourceRoot(): string | null {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  return existsSync(join(root, 'packages/core/src/agents/prompt-budget.ts')) ? root : null;
}

async function sideboardBuild(root: string | null): Promise<ReplayRunFile['sideboard']> {
  if (!root) return { root: null, commit: null, dirty: null };
  try {
    const [head, status] = await Promise.all([
      git(['rev-parse', 'HEAD'], root, { timeoutMs: 10_000 }),
      git(['status', '--porcelain'], root, { timeoutMs: 10_000 }),
    ]);
    return { root, commit: head.stdout.trim(), dirty: status.stdout.trim().length > 0 };
  } catch {
    return { root, commit: null, dirty: null };
  }
}

/**
 * Words of injected prompt text for the Sideboard build doing the run.
 * `prompt-budget.ts` is test-only (it imports `typescript`), so it runs as the
 * same script CI and `pnpm --filter @sideboard-ai/core prompt-budget` use.
 */
async function measurePromptWords(
  root: string | null,
): Promise<{ total: PromptBudgetTotal | null; error?: string }> {
  if (!root) return { total: null, error: 'not a Sideboard source checkout' };
  try {
    const { stdout } = await run('pnpm', ['--filter', '@sideboard-ai/core', 'prompt-budget'], {
      cwd: root,
      timeoutMs: 180_000,
    });
    const total = parsePromptBudgetTable(stdout);
    return total ? { total } : { total: null, error: 'prompt-budget printed no table' };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { total: null, error: message.trim().slice(-400) };
  }
}

/**
 * The checkout holding the suite (`replay/`) and the results (`.context/replay/`):
 * `--repo` itself, which may be a worktree. Workspaces are made from the
 * project it belongs to (`resolveRepoRoot`), like `sideboard new`.
 */
async function suiteRoot(repo: string): Promise<string> {
  const { stdout } = await git(['rev-parse', '--show-toplevel'], resolve(repo), { timeoutMs: 10_000 });
  return stdout.trim();
}

function splitList(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

function oneLine(text: string, max: number): string {
  const line = text.split('\n')[0]!.trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** `sideboard replay run|ls` — the replay suite in `replay/tasks/`. */
export function registerReplayCommand(program: Command): void {
  const replay = program
    .command('replay')
    .description('Replay real tasks from this repo against agents; record pass, cost, turns, and time');

  replay
    .command('ls')
    .description('List replay tasks (replay/tasks/*.json)')
    .option('--repo <path>', 'repo path', process.cwd())
    .action(async (opts: { repo: string }) => {
      const tasks = loadReplayTasks(join(await suiteRoot(opts.repo), REPLAY_TASKS_DIR));
      if (!tasks.length) {
        console.log('(no replay tasks)');
        return;
      }
      const idWidth = Math.max(...tasks.map((t) => t.id.length));
      for (const t of tasks) {
        console.log(
          `${t.id.padEnd(idWidth)}  ${t.kind.padEnd(13)}  ${t.baseCommit.slice(0, 8)}  ${`${t.timeout}s`.padStart(5)}  ${chalk.dim(oneLine(t.prompt, 72))}`,
        );
      }
    });

  replay
    .command('run')
    .description('Run each task with each agent in a new workspace at the task’s base commit, then its check')
    .requiredOption('--agents <list>', `comma-separated: ${REPLAY_AGENT_NAMES.join(',')}`)
    .option('--tasks <ids>', 'comma-separated task ids (default: all)')
    .option('--repo <path>', 'repo path', process.cwd())
    .action(async (opts: { agents: string; tasks?: string; repo: string }) => {
      const agents = splitList(opts.agents);
      if (!agents.length) throw new Error('--agents is required');
      for (const a of agents) replayAgentSpec(a);
      const [suite, repoPath] = await Promise.all([suiteRoot(opts.repo), resolveRepoRoot(opts.repo)]);
      const replayDir = join(suite, 'replay');
      const tasksDir = join(suite, REPLAY_TASKS_DIR);
      const tasks = selectReplayTasks(loadReplayTasks(tasksDir), splitList(opts.tasks));
      if (!tasks.length) throw new Error(`No replay tasks in ${tasksDir}`);

      const root = sideboardSourceRoot();
      const orch = getOrchestrator();
      console.log(chalk.dim('Measuring injected prompt words…'));
      const [sideboard, budget] = await Promise.all([
        sideboardBuild(root),
        measurePromptWords(root),
        orch.reconcile(repoPath),
      ]);
      if (budget.error) console.log(chalk.yellow(`Prompt words not measured: ${budget.error}`));
      console.log(
        chalk.dim(`Replaying ${tasks.length} task(s) × ${agents.length} agent(s) in ${repoPath}`),
      );
      const runFile = await runReplay({
        tasks,
        agents,
        repoPath,
        replayDir,
        harness: createOrchestratorReplayHarness(orch),
        sideboard,
        budget,
        onProgress: (line) => console.log(chalk.dim(`${new Date().toLocaleTimeString()}  ${line}`)),
        onResult: (r) =>
          console.log(
            `${r.pass ? chalk.green('PASS') : chalk.red('FAIL')}  ${r.task} × ${r.agent}${r.error ? chalk.yellow(`  (${r.error})`) : ''}`,
          ),
      });

      const path = writeReplayRun(join(suite, '.context', 'replay'), runFile);
      console.log('');
      console.log(formatReplayTable(runFile.results));
      console.log('');
      console.log(`Results: ${path}`);

      const left = runFile.results.filter((r) => r.threadId);
      if (left.length) {
        console.log('');
        console.log('Replay workspaces are left in place to inspect. Archive each when done:');
        for (const r of left) {
          console.log(`  sideboard rm ${r.threadId!.slice(0, 8)}   # ${r.task} × ${r.agent}  ${r.worktreePath ?? ''}`);
        }
      }
      // Orchestrator timers and watchers would keep the CLI alive.
      process.exit(0);
    });
}
