import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { ensureAgentPath } from '../agents/path.js';
import { git } from '../git/run.js';
import { fetchOriginForWorktree, removeWorktree } from '../git/worktree.js';
import { stripNestedElectronEnv } from '../hook/nested-electron-env.js';
import { applyWorktreePkgCacheEnv } from '../hook/worktree-pkg-cache.js';
import { compareReplayRuns, writeReplayComparison, type ReplayComparison } from './compare.js';
import { replayStamp } from './record.js';
import type { ReplayRunFile } from './types.js';

/** Under the suite checkout: run files, comparisons, and the base worktree. */
export const REPLAY_OUT_DIR = join('.context', 'replay');
/** Each run's own store: `.context/replay/stores/<time>/`. */
export const REPLAY_STORES_DIR = join(REPLAY_OUT_DIR, 'stores');
/** The CLI a built checkout runs (`packages/cli/dist/index.js`). */
const CLI_ENTRY = join('packages', 'cli', 'dist', 'index.js');
/** Only what `replay run` needs: the CLI and core (no desktop, no phone). */
const CLI_FILTER = '@sideboard-ai/cli...';

export interface ReplayCompareOptions {
  /** This Sideboard source checkout: the head side (already built), and where the base worktree comes from. */
  sourceRoot: string;
  /** The checkout holding the suite (`replay/`) and the results (`.context/replay/`). Both sides run its tasks. */
  suite: string;
  /** Git ref for the base side, e.g. `origin/main`. */
  base: string;
  agents: string[];
  /** Task ids; empty = every task. */
  tasks: string[];
  repeat: number;
  /** Leave the base worktree, both stores, and the replay workspaces in place. */
  keep: boolean;
  /** Progress and the children's output, one line at a time. */
  onLine: (line: string) => void;
}

export interface ReplayCompareOutcome {
  comparison: ReplayComparison;
  paths: { json: string; markdown: string };
}

/** What every child of one compare shares. */
export interface CompareContext {
  suite: string;
  onLine: (line: string) => void;
  /** Children running now; a stop signal ends them. */
  children: Set<ChildProcess>;
  /** The signal that stopped this compare; later steps are skipped, cleanup still runs. */
  stopped: NodeJS.Signals | null;
  /**
   * No MCP entry from this process, so each side's CLI points its agents at its
   * own built MCP server; no host Electron keys; the suite's worktree pnpm store
   * (never `~/.pnpm-store`).
   */
  env: NodeJS.ProcessEnv;
}

export function compareContext(suite: string, onLine: (line: string) => void): CompareContext {
  ensureAgentPath();
  const env = stripNestedElectronEnv(process.env);
  delete env.SIDEBOARD_MCP_ENTRY;
  applyWorktreePkgCacheEnv(env, suite);
  return { suite, onLine, env, children: new Set(), stopped: null };
}

/** Run a command, passing each line of its stdout and stderr to `onLine`. Resolves with the exit code. */
export function stream(cmd: string, args: string[], cwd: string, ctx: CompareContext, onLine: (line: string) => void) {
  return new Promise<number>((done, fail) => {
    const child = spawn(cmd, args, { cwd, env: ctx.env, stdio: ['ignore', 'pipe', 'pipe'] });
    ctx.children.add(child);
    for (const out of [child.stdout, child.stderr]) createInterface({ input: out, crlfDelay: Infinity }).on('line', onLine);
    child.on('error', fail);
    child.on('close', (code) => {
      ctx.children.delete(child);
      done(code ?? 1);
    });
  });
}

/** A compare a stop signal ended after it cleaned up; `exitCode` is the shell's 128 + signal number. */
export class ReplayCompareStopped extends Error {
  readonly exitCode: number;
  constructor(readonly signal: NodeJS.Signals) {
    super(`Stopped by ${signal}.`);
    this.exitCode = 128 + (osConstants.signals[signal] ?? 15);
  }
}

/** Throw once a stop signal arrived, so no later step starts. */
function throwIfStopped(ctx: CompareContext): void {
  if (ctx.stopped) throw new ReplayCompareStopped(ctx.stopped);
}

/** What {@link watchStopSignals} listens on; `process` in the CLI. */
export interface SignalSource {
  on(signal: NodeJS.Signals, handler: (signal: NodeJS.Signals) => void): unknown;
  off(signal: NodeJS.Signals, handler: (signal: NodeJS.Signals) => void): unknown;
  exit(code: number): never;
}

const STOP_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
/**
 * One Ctrl-C reaches every process in the group, and the CLI's launcher
 * forwards it too, so the same stop can arrive twice within this window.
 */
const REPEAT_SIGNAL_MS = 2000;

/**
 * SIGINT / SIGTERM stop the compare instead of killing it: the first ends the
 * running child and marks `ctx.stopped`, so the run fails at its next step and
 * cleanup removes the base worktree and stores. A later signal, past
 * {@link REPEAT_SIGNAL_MS}, exits without cleanup. Returns the unsubscribe.
 */
export function watchStopSignals(ctx: CompareContext, source: SignalSource = process, now = Date.now): () => void {
  let firstAt = 0;
  const handler = (signal: NodeJS.Signals) => {
    if (!ctx.stopped) {
      ctx.stopped = signal;
      firstAt = now();
      ctx.onLine(`${signal}: stopping; the base worktree and stores are removed next (signal again to skip that).`);
      for (const child of ctx.children) child.kill('SIGTERM');
    } else if (now() - firstAt > REPEAT_SIGNAL_MS) {
      ctx.onLine(`${signal} again: exiting without cleanup. Remove what is left with: sideboard replay rm --all`);
      source.exit(new ReplayCompareStopped(signal).exitCode);
    }
  };
  for (const s of STOP_SIGNALS) source.on(s, handler);
  return () => {
    for (const s of STOP_SIGNALS) source.off(s, handler);
  };
}

function prefixed(ctx: CompareContext, prefix: string): (line: string) => void {
  return (line) => ctx.onLine(`${prefix}${line}`);
}

async function must(label: string, cmd: string, args: string[], cwd: string, ctx: CompareContext, prefix: string) {
  throwIfStopped(ctx);
  const code = await stream(cmd, args, cwd, ctx, prefixed(ctx, prefix));
  throwIfStopped(ctx);
  if (code !== 0) throw new Error(`${label} failed (exit ${code}): ${cmd} ${args.join(' ')}`);
}

/** Install (base only) and build the CLI and core in `root`. */
async function buildCli(ctx: CompareContext, name: string, root: string, install: boolean): Promise<void> {
  const prefix = `${name} build │ `;
  if (install) {
    ctx.onLine(`Installing the ${name} build's CLI and core in ${root}`);
    const args = ['install', '--frozen-lockfile', '--prefer-offline', '--filter', CLI_FILTER];
    await must(`${name} install`, 'pnpm', args, root, ctx, prefix);
  }
  ctx.onLine(`Building the ${name} CLI and core`);
  await must(`${name} build`, 'pnpm', ['--filter', CLI_FILTER, 'run', 'build'], root, ctx, prefix);
  if (!existsSync(join(root, CLI_ENTRY))) throw new Error(`${name} build has no ${CLI_ENTRY}`);
}

/**
 * Build this checkout's CLI and core for the head side. Call it before
 * {@link runReplayCompare}, from a process that then exits: the build replaces
 * the dist that process is running from, so the compare itself runs in a new one.
 */
export function buildReplayHeadCli(sourceRoot: string, suite: string, onLine: (line: string) => void): Promise<void> {
  return buildCli(compareContext(suite, onLine), 'head', sourceRoot, false);
}

function storeNames(suite: string): Set<string> {
  const dir = join(suite, REPLAY_STORES_DIR);
  return new Set(existsSync(dir) ? readdirSync(dir) : []);
}

/**
 * The run file from one line of `replay run` output (`Results: <path>`, printed
 * after the table); null for any other line.
 */
export function replayRunFileFromLine(line: string): string | null {
  return /^Results: (.+\.json)\s*$/.exec(line.trim())?.[1] ?? null;
}

/**
 * One side's suite run: its own CLI, its own store (made by `replay run`), the
 * suite's tasks. Adds that store to `stores` even when the run fails.
 */
async function runSide(
  ctx: CompareContext,
  name: 'base' | 'head',
  root: string,
  opts: ReplayCompareOptions,
  stores: Set<string>,
): Promise<{ runFile: string; run: ReplayRunFile }> {
  throwIfStopped(ctx);
  const before = storeNames(ctx.suite);
  const args = [join(root, CLI_ENTRY), 'replay', 'run', '--agents', opts.agents.join(','), '--repo', ctx.suite];
  if (opts.tasks.length) args.push('--tasks', opts.tasks.join(','));
  // --repeat came with per-run stores (PR 546); a base without it fails here rather than replaying in the app.
  args.push('--repeat', String(opts.repeat));
  ctx.onLine(`Running the suite with the ${name} build (${root})`);
  const show = prefixed(ctx, `${name} │ `);
  const found: { runFile: string | null } = { runFile: null };
  const code = await stream(process.execPath, args, ctx.suite, ctx, (line) => {
    found.runFile = replayRunFileFromLine(line) ?? found.runFile;
    show(line);
  });
  const { runFile } = found;
  const run = runFile ? (JSON.parse(readFileSync(runFile, 'utf8')) as ReplayRunFile) : null;
  // The run file names its store; a run that wrote none left a new folder, if any.
  if (run?.host?.appData) stores.add(run.host.appData);
  else for (const s of storeNames(ctx.suite)) if (!before.has(s)) stores.add(join(ctx.suite, REPLAY_STORES_DIR, s));
  throwIfStopped(ctx);
  if (code !== 0 || !runFile || !run) {
    throw new Error(`The ${name} replay run failed (exit ${code})${runFile ? '' : ' and wrote no run file'}.`);
  }
  return { runFile, run };
}

/**
 * Purge both runs' replay workspaces and stores (`replay rm`, with this
 * checkout's CLI), remove the base worktree, and say what was left.
 */
async function cleanUp(ctx: CompareContext, sourceRoot: string, baseDir: string, stores: Set<string>): Promise<void> {
  const left: string[] = [];
  if (stores.size) {
    ctx.onLine('Removing the replay workspaces and both stores');
    const rm = [join(sourceRoot, CLI_ENTRY), 'replay', 'rm', ...stores];
    const code = await stream(process.execPath, rm, ctx.suite, ctx, prefixed(ctx, 'cleanup │ ')).catch(() => 1);
    for (const s of stores) if (existsSync(s)) left.push(s);
    if (code !== 0 && !left.length) left.push('(replay rm failed; see its output above)');
  }
  if (existsSync(baseDir)) {
    ctx.onLine(`Removing the base worktree ${baseDir}`);
    await removeWorktree(sourceRoot, baseDir);
    if (existsSync(baseDir)) left.push(baseDir);
  }
  if (!left.length) {
    ctx.onLine(`Removed the base worktree and ${stores.size} replay store(s) with their workspaces.`);
    return;
  }
  ctx.onLine('Not removed:');
  for (const p of left) ctx.onLine(`  ${p}`);
}

/**
 * `sideboard replay compare`: build `base` in a temporary worktree, run the
 * suite with that build and with this checkout's (built first,
 * {@link buildReplayHeadCli}), each in its own store, and compare pass rate,
 * cost, tools, and time per task × agent. Both run files and the comparison
 * stay in `.context/replay/`; the base worktree, the stores, and their replay
 * workspaces are removed unless `keep`.
 */
export async function runReplayCompare(opts: ReplayCompareOptions): Promise<ReplayCompareOutcome> {
  const { sourceRoot } = opts;
  const ctx = compareContext(opts.suite, opts.onLine);
  if (!existsSync(join(sourceRoot, CLI_ENTRY))) throw new Error(`The head build has no ${CLI_ENTRY}`);
  // `origin/main` → fetch it first, so the base is current. Other refs are used as they are.
  if (opts.base.startsWith('origin/') && !(await fetchOriginForWorktree(sourceRoot, opts.base, { timeoutMs: 120_000 }))) {
    ctx.onLine(`Could not fetch ${opts.base}; using the local ref.`);
  }
  const [resolved, head] = await Promise.all([
    git(['rev-parse', '--verify', '--quiet', `${opts.base}^{commit}`], sourceRoot, { timeoutMs: 10_000, reject: false }),
    git(['rev-parse', 'HEAD'], sourceRoot, { timeoutMs: 10_000 }),
  ]);
  const baseSha = resolved.stdout.trim();
  if (resolved.exitCode !== 0 || !baseSha) throw new Error(`--base ${opts.base} is not a commit in ${sourceRoot}`);
  const headSha = head.stdout.trim();

  const outDir = resolve(opts.suite, REPLAY_OUT_DIR);
  const baseDir = join(outDir, `compare-${replayStamp(new Date().toISOString())}-base`);
  const stores = new Set<string>();
  ctx.onLine(`Base ${opts.base} = ${baseSha.slice(0, 10)}; head = ${headSha.slice(0, 10)}`);

  const unwatch = watchStopSignals(ctx);
  try {
    throwIfStopped(ctx);
    await git(['worktree', 'add', '--detach', baseDir, baseSha], sourceRoot, { timeoutMs: 120_000 });
    await buildCli(ctx, 'base', baseDir, true);
    const base = await runSide(ctx, 'base', baseDir, opts, stores);
    const headRun = await runSide(ctx, 'head', sourceRoot, opts, stores);
    const comparison = compareReplayRuns({
      base: { ref: opts.base, commit: baseSha, ...base },
      head: { ref: 'HEAD', commit: headSha, ...headRun },
    });
    return { comparison, paths: writeReplayComparison(outDir, comparison) };
  } finally {
    if (!opts.keep) await cleanUp(ctx, sourceRoot, baseDir, stores);
    else {
      ctx.onLine(`Kept the base worktree ${baseDir}`);
      for (const s of stores) ctx.onLine(`Kept store ${s} (remove with: sideboard replay rm ${s})`);
    }
    unwatch();
  }
}
