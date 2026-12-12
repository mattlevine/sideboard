import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import chalk from 'chalk';
import type { Command } from 'commander';
import {
  REPLAY_AGENT_NAMES,
  REPLAY_OUT_DIR,
  REPLAY_STORES_DIR,
  REPLAY_TASKS_DIR,
  ReplayCompareStopped,
  buildReplayHeadCli,
  builtMcpEntry,
  createOrchestratorReplayHarness,
  formatReplayCompareTable,
  formatReplayTable,
  getOrchestrator,
  git,
  isolateReplayStore,
  loadReplayTasks,
  openReplayStore,
  parsePromptBudgetTable,
  replayAgentSpec,
  resolveRepoRoot,
  run,
  replayStamp,
  runReplay,
  runReplayCompare,
  selectReplayTasks,
  useReplayStore,
  writeReplayRun,
  type PromptBudgetTotal,
  type ReplayRunFile,
} from '@sideboard-ai/core';

/** The built core this CLI imports (`packages/core/dist`); its MCP server is the one agents get. */
function coreDistDir(): string {
  return dirname(createRequire(import.meta.url).resolve('@sideboard-ai/core'));
}

/** How to run this same CLI again (the checkout's, not the `sideboard` on PATH). */
function thisCli(): string {
  const entry = process.argv[1];
  return entry ? `node ${entry}` : 'sideboard';
}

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

function parseRepeat(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--repeat must be a whole number ≥ 1, got ${raw}`);
  return n;
}

/**
 * A store to clean: a store folder, or a run file whose `host.appData` names one.
 * Run files from before isolation have no store; their chats are in the default one.
 */
function storeFromArg(arg: string): string {
  const path = resolve(arg);
  if (!path.endsWith('.json')) return path;
  const run = JSON.parse(readFileSync(path, 'utf8')) as Partial<ReplayRunFile>;
  if (!run.host?.appData) {
    throw new Error(`${arg} ran in the default store; archive its workspaces with sideboard rm <id>.`);
  }
  return run.host.appData;
}

/**
 * The stores `replay rm` will delete. Each named one must be a finished
 * replay store (`openReplayStore`), or nothing is removed. `--all` skips any
 * folder in the stores dir that is not one, and any whose run is still going.
 */
async function replayStoresToRemove(runs: string[], all: { repo: string } | null): Promise<string[]> {
  const stores: string[] = [];
  for (const arg of runs) {
    const path = storeFromArg(arg);
    if (!existsSync(path)) {
      console.log(chalk.dim(`${arg}: already removed`));
      continue;
    }
    const store = openReplayStore(path);
    if (store.running) throw new Error(`${arg}: its replay run (pid ${store.pid}) is still going; nothing removed.`);
    stores.push(store.dir);
  }
  if (all) {
    const dir = join(await suiteRoot(all.repo), REPLAY_STORES_DIR);
    for (const name of existsSync(dir) ? readdirSync(dir) : []) {
      const path = join(dir, name);
      try {
        const store = openReplayStore(path);
        if (store.running) console.log(chalk.dim(`Skipped ${path}: its replay run (pid ${store.pid}) is still going`));
        else stores.push(store.dir);
      } catch (err) {
        console.log(chalk.dim(`Skipped: ${err instanceof Error ? err.message : String(err)}`));
      }
    }
  }
  return stores;
}

/**
 * Purge every chat in one replay store (worktree folder and branch included),
 * then delete the store. When a purge fails or a folder is still there, the
 * store is kept so it can be found again; returns how many were kept.
 */
async function removeReplayStore(store: string): Promise<number> {
  // Same switch the run made: every read below is against this store.
  useReplayStore(store);
  const orch = getOrchestrator();
  const left: string[] = [];
  for (const thread of orch.getThreads(true)) {
    const label = thread.worktreePath ?? thread.id;
    try {
      await orch.purge(thread.id, { deleteBranch: true });
    } catch (err) {
      console.log(chalk.yellow(`${thread.id.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`));
      left.push(label);
      continue;
    }
    if (thread.worktreePath && existsSync(thread.worktreePath)) left.push(label);
    else console.log(`Removed ${label}`);
  }
  if (left.length) {
    console.log(chalk.yellow(`Kept ${store}; these were not removed:`));
    for (const p of left) console.log(`  ${p}`);
  } else {
    rmSync(store, { recursive: true, force: true });
    console.log(chalk.dim(`Removed store ${store}`));
  }
  return left.length;
}

/** Set on the `replay compare` process started after the head build. */
const HEAD_BUILT_ENV = 'SIDEBOARD_REPLAY_COMPARE_HEAD_BUILT';

/**
 * Run this same command again in a new process (same node flags and args);
 * resolves with its exit code. SIGINT / SIGTERM go to that process, which
 * cleans up before it exits, so this one waits for it instead of dying first.
 */
function rerunWithHeadBuilt(): Promise<number> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
      stdio: 'inherit',
      env: { ...process.env, [HEAD_BUILT_ENV]: '1' },
    });
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, forward);
    child.on('error', fail);
    child.on('close', (code, signal) => done(code ?? (signal ? 128 + (osConstants.signals[signal] ?? 15) : 1)));
  });
}

function oneLine(text: string, max: number): string {
  const line = text.split('\n')[0]!.trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** `sideboard replay ls|run|compare|rm` — the replay suite in `replay/tasks/`. */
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
    .option('--repeat <n>', 'run each task × agent this many times; prints a pass rate and means', parseRepeat, 1)
    .option('--repo <path>', 'repo path', process.cwd())
    .action(async (opts: { agents: string; tasks?: string; repeat: number; repo: string }) => {
      const agents = splitList(opts.agents);
      if (!agents.length) throw new Error('--agents is required');
      for (const a of agents) replayAgentSpec(a);
      const { repeat } = opts;
      const runLabel = (r: { run: number }) => (repeat > 1 ? ` run ${r.run}` : '');
      const [suite, repoPath] = await Promise.all([suiteRoot(opts.repo), resolveRepoRoot(opts.repo)]);
      const replayDir = join(suite, 'replay');
      const tasksDir = join(suite, REPLAY_TASKS_DIR);
      const tasks = selectReplayTasks(loadReplayTasks(tasksDir), splitList(opts.tasks));
      if (!tasks.length) throw new Error(`No replay tasks in ${tasksDir}`);

      // Its own store, before anything reads one. A running desktop app would
      // otherwise take these turns and measure the installed build's prompts.
      const stamp = replayStamp(new Date().toISOString());
      const distDir = coreDistDir();
      const mcpEntry = builtMcpEntry(distDir);
      const host = isolateReplayStore({ appData: join(suite, REPLAY_STORES_DIR, stamp), mcpEntry });
      console.log(chalk.dim(`Store: ${host.appData} (turns run in this process, pid ${host.pid})`));
      if (host.desktopWasRunning) {
        console.log(chalk.dim('Sideboard.app is running; this replay keeps its turns out of the app.'));
      }
      if (!mcpEntry) {
        console.log(chalk.yellow(`No built MCP server in ${distDir}; agents get Sideboard's default lookup.`));
      }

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
        chalk.dim(
          `Replaying ${tasks.length} task(s) × ${agents.length} agent(s)${repeat > 1 ? ` × ${repeat} runs` : ''} in ${repoPath}`,
        ),
      );
      const runFile = await runReplay({
        tasks,
        agents,
        repeat,
        host,
        repoPath,
        replayDir,
        harness: createOrchestratorReplayHarness(orch),
        sideboard,
        budget,
        onProgress: (line) => console.log(chalk.dim(`${new Date().toLocaleTimeString()}  ${line}`)),
        onResult: (r) =>
          console.log(
            `${r.pass ? chalk.green('PASS') : chalk.red('FAIL')}  ${r.task} × ${r.agent}${runLabel(r)}${r.error ? chalk.yellow(`  (${r.error})`) : ''}`,
          ),
      });

      const path = writeReplayRun(join(suite, REPLAY_OUT_DIR), runFile);
      console.log('');
      console.log(formatReplayTable(runFile.results, runFile.summary));
      console.log('');
      // `replay compare` reads the run file from this line (`replayRunFileFromLine`), on bases too.
      console.log(`Results: ${path}`);

      const left = runFile.results.filter((r) => r.worktreePath);
      if (left.length) {
        // These chats live only in the run's store, so the app and a plain
        // `sideboard rm` cannot see them; `replay rm` reads that store.
        console.log('');
        console.log('Replay workspaces are left in place to inspect:');
        for (const r of left) {
          console.log(`  ${r.worktreePath}   # ${r.task} × ${r.agent}${runLabel(r)}`);
        }
        console.log(`Chats: SIDEBOARD_APP_DATA=${host.appData} ${thisCli()} ls`);
        console.log(`Remove the folders, branches, and store: ${thisCli()} replay rm ${path}`);
      }
      // Orchestrator timers and watchers would keep the CLI alive.
      process.exit(0);
    });

  replay
    .command('compare')
    .description('Run the suite with a base build and with this checkout, and print the difference per task × agent')
    .requiredOption('--agents <list>', `comma-separated: ${REPLAY_AGENT_NAMES.join(',')}`)
    .option('--base <ref>', 'git ref to compare against (built in a temporary worktree)', 'origin/main')
    .option('--tasks <ids>', 'comma-separated task ids (default: all)')
    .option(
      '--repeat <n>',
      'runs per task × agent on each side; 3 or more shows each side’s range and labels each delta better, worse, or within noise',
      parseRepeat,
      1,
    )
    .option('--keep', 'keep the base worktree, both stores, and the replay workspaces')
    .option('--repo <path>', 'repo path', process.cwd())
    .action(
      async (opts: { agents: string; base: string; tasks?: string; repeat: number; keep?: boolean; repo: string }) => {
        const agents = splitList(opts.agents);
        if (!agents.length) throw new Error('--agents is required');
        for (const a of agents) replayAgentSpec(a);
        const sourceRoot = sideboardSourceRoot();
        if (!sourceRoot) throw new Error('replay compare builds Sideboard from source; run it from a Sideboard checkout.');
        const suite = await suiteRoot(opts.repo);
        const taskIds = splitList(opts.tasks);
        // Fail on a typo before building anything.
        if (!selectReplayTasks(loadReplayTasks(join(suite, REPLAY_TASKS_DIR)), taskIds).length) {
          throw new Error(`No replay tasks in ${join(suite, REPLAY_TASKS_DIR)}`);
        }
        const onLine = (line: string) => console.log(chalk.dim(line));
        const headBuilt = process.env[HEAD_BUILT_ENV] === '1';
        delete process.env[HEAD_BUILT_ENV];
        if (!headBuilt) {
          // The head build replaces the dist this process is running from, so
          // the compare runs in a new process that loads the fresh build.
          await buildReplayHeadCli(sourceRoot, suite, onLine);
          process.exit(await rerunWithHeadBuilt());
        }
        const { comparison, paths } = await runReplayCompare({
          sourceRoot,
          suite,
          base: opts.base,
          agents,
          tasks: taskIds,
          repeat: opts.repeat,
          keep: Boolean(opts.keep),
          onLine,
        }).catch((err: unknown) => {
          if (!(err instanceof ReplayCompareStopped)) throw err;
          console.log(chalk.yellow(err.message));
          process.exit(err.exitCode);
        });
        console.log('');
        console.log(formatReplayCompareTable(comparison));
        console.log('');
        console.log(`Base run: ${comparison.base.runFile}`);
        console.log(`Head run: ${comparison.head.runFile}`);
        console.log(`Comparison: ${paths.json}`);
        console.log(`For the pull request: ${paths.markdown}`);
        process.exit(0);
      },
    );

  replay
    .command('rm')
    .description('Remove replay workspaces (folders and branches) and their store')
    .argument('[runs...]', 'run files (.context/replay/<time>.json) or store folders')
    .option('--all', `every finished store in ${REPLAY_STORES_DIR}`)
    .option('--repo <path>', 'repo path', process.cwd())
    .action(async (runs: string[], opts: { all?: boolean; repo: string }) => {
      if (!runs.length && !opts.all) throw new Error('Name a run file or store, or pass --all');
      const stores = await replayStoresToRemove(runs, opts.all ? { repo: opts.repo } : null);
      let left = 0;
      for (const store of stores) left += await removeReplayStore(store);
      process.exit(left ? 1 : 0);
    });
}
