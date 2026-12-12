import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ensureAgentPath } from '../agents/path.js';
import { git } from '../git/run.js';
import { compareReplayRuns, writeReplayComparison, type ReplayComparison } from './compare.js';
import { replayStamp } from './record.js';
import type { ReplayRunFile } from './types.js';

/** Under the suite checkout: results, the base worktree, and each run's store. */
const REPLAY_OUT_DIR = join('.context', 'replay');
const STORES_DIR = join(REPLAY_OUT_DIR, 'stores');
/** The CLI a built checkout runs (`packages/cli/dist/index.js`). */
const CLI_ENTRY = join('packages', 'cli', 'dist', 'index.js');
/** Only what `replay run` needs: the CLI and core (no desktop, no phone). */
const CLI_FILTER = '@sideboard-ai/cli...';

export interface ReplayCompareOptions {
  /** This Sideboard source checkout: the head side, and where the base worktree comes from. */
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

/** Run a command, streaming each output line with a prefix. Resolves with its exit code and stdout. */
function stream(
  cmd: string,
  args: string[],
  opts: { cwd: string; prefix: string; env?: NodeJS.ProcessEnv; onLine: (line: string) => void },
): Promise<{ code: number; stdout: string }> {
  ensureAgentPath();
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    const pipe = (src: NodeJS.ReadableStream, keep: boolean) => {
      let rest = '';
      src.setEncoding('utf8');
      src.on('data', (chunk: string) => {
        if (keep) stdout += chunk;
        const lines = (rest + chunk).split('\n');
        rest = lines.pop() ?? '';
        for (const l of lines) opts.onLine(`${opts.prefix}${l}`);
      });
      src.on('end', () => {
        if (rest) opts.onLine(`${opts.prefix}${rest}`);
      });
    };
    pipe(child.stdout, true);
    pipe(child.stderr, false);
    child.on('error', fail);
    child.on('close', (code) => done({ code: code ?? 1, stdout }));
  });
}

async function must(
  label: string,
  cmd: string,
  args: string[],
  opts: Parameters<typeof stream>[2],
): Promise<string> {
  const { code, stdout } = await stream(cmd, args, opts);
  if (code !== 0) throw new Error(`${label} failed (exit ${code}): ${cmd} ${args.join(' ')}`);
  return stdout;
}

/** `origin/main` → fetch `main` from `origin` first, so the base is current. Other refs are used as they are. */
async function fetchRemoteRef(root: string, ref: string, onLine: (l: string) => void): Promise<void> {
  const { stdout } = await git(['remote'], root, { timeoutMs: 10_000 });
  const remote = stdout.split('\n').map((s) => s.trim()).find((r) => r && ref.startsWith(`${r}/`));
  if (!remote) return;
  const branch = ref.slice(remote.length + 1);
  const res = await git(['fetch', '--quiet', remote, branch], root, { timeoutMs: 120_000, reject: false });
  if (res.exitCode !== 0) onLine(`Could not fetch ${ref}; using the local ref. ${res.stderr.trim().split('\n')[0] ?? ''}`);
}

function storeNames(suite: string): Set<string> {
  const dir = join(suite, STORES_DIR);
  return new Set(existsSync(dir) ? readdirSync(dir) : []);
}

/** The `Results: <path>` line `replay run` prints last. */
export function replayRunFileFromOutput(stdout: string): string | null {
  const lines = stdout.split('\n').map((l) => /^Results: (.+\.json)\s*$/.exec(l.trim())?.[1]).filter(Boolean);
  return lines.at(-1) ?? null;
}

/**
 * Env for a side's `replay run`: no MCP entry from this process, so that side's
 * CLI points its agents at its own built MCP server. A pnpm store in the
 * suite's worktree cache when Sideboard did not set one (never `~/.pnpm-store`).
 */
function childEnv(suite: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.SIDEBOARD_MCP_ENTRY;
  env.npm_config_store_dir ??= join(suite, '.context', '.sideboard', 'pkg-cache', 'pnpm-store');
  return env;
}

/** One side's suite run: its own CLI, its own store (made by `replay run`), the suite's tasks. */
async function runSide(
  name: 'base' | 'head',
  root: string,
  opts: ReplayCompareOptions,
  stores: Set<string>,
): Promise<{ runFile: string; run: ReplayRunFile }> {
  const before = storeNames(opts.suite);
  const args = [join(root, CLI_ENTRY), 'replay', 'run', '--agents', opts.agents.join(','), '--repo', opts.suite];
  if (opts.tasks.length) args.push('--tasks', opts.tasks.join(','));
  // Older bases have no --repeat; leave it off when it is the default.
  if (opts.repeat > 1) args.push('--repeat', String(opts.repeat));
  opts.onLine(`Running the suite with the ${name} build (${root})`);
  const result = await stream(process.execPath, args, {
    cwd: opts.suite,
    prefix: `${name} │ `,
    env: childEnv(opts.suite),
    onLine: opts.onLine,
  });
  for (const s of storeNames(opts.suite)) if (!before.has(s)) stores.add(join(opts.suite, STORES_DIR, s));
  const runFile = replayRunFileFromOutput(result.stdout);
  if (result.code !== 0 || !runFile) {
    throw new Error(`The ${name} replay run failed (exit ${result.code})${runFile ? '' : ' and wrote no run file'}.`);
  }
  return { runFile, run: JSON.parse(readFileSync(runFile, 'utf8')) as ReplayRunFile };
}

/** Install and build the CLI and core in `root`. */
async function buildCli(name: string, root: string, opts: ReplayCompareOptions, install: boolean): Promise<void> {
  const env = childEnv(opts.suite);
  const prefix = `${name} build │ `;
  if (install) {
    opts.onLine(`Installing the ${name} build's CLI and core in ${root}`);
    await must(`${name} install`, 'pnpm', ['install', '--frozen-lockfile', '--prefer-offline', '--filter', CLI_FILTER], {
      cwd: root,
      prefix,
      env,
      onLine: opts.onLine,
    });
  }
  opts.onLine(`Building the ${name} CLI and core`);
  await must(`${name} build`, 'pnpm', ['--filter', CLI_FILTER, 'run', 'build'], { cwd: root, prefix, env, onLine: opts.onLine });
  if (!existsSync(join(root, CLI_ENTRY))) throw new Error(`${name} build has no ${CLI_ENTRY}`);
}

/**
 * Purge both runs' replay workspaces and stores (`replay rm`, with this
 * checkout's CLI), then remove the base worktree. Returns what was left.
 */
async function cleanUp(
  opts: ReplayCompareOptions,
  baseDir: string,
  stores: Set<string>,
): Promise<string[]> {
  const left: string[] = [];
  if (stores.size) {
    opts.onLine('Removing the replay workspaces and both stores');
    const rm = await stream(process.execPath, [join(opts.sourceRoot, CLI_ENTRY), 'replay', 'rm', ...stores], {
      cwd: opts.suite,
      prefix: 'cleanup │ ',
      env: childEnv(opts.suite),
      onLine: opts.onLine,
    }).catch((err: unknown) => ({ code: 1, stdout: String(err) }));
    for (const s of stores) if (existsSync(s)) left.push(s);
    if (rm.code !== 0 && !left.length) left.push('(replay rm failed; see its output above)');
  }
  if (existsSync(baseDir)) {
    opts.onLine(`Removing the base worktree ${baseDir}`);
    const res = await git(['worktree', 'remove', '--force', baseDir], opts.sourceRoot, {
      timeoutMs: 120_000,
      reject: false,
    });
    if (res.exitCode !== 0 || existsSync(baseDir)) left.push(baseDir);
  }
  await git(['worktree', 'prune'], opts.sourceRoot, { timeoutMs: 30_000, reject: false });
  return left;
}

/**
 * `sideboard replay compare`: build `base` in a temporary worktree, run the
 * suite with that build and with this checkout's, each in its own store, and
 * compare pass rate, cost, tools, and time per task × agent. Both run files
 * and the comparison stay in `.context/replay/`; the base worktree, the
 * stores, and their replay workspaces are removed unless `keep`.
 */
export async function runReplayCompare(opts: ReplayCompareOptions): Promise<ReplayCompareOutcome> {
  const { sourceRoot, onLine } = opts;
  await fetchRemoteRef(sourceRoot, opts.base, onLine);
  const resolved = await git(['rev-parse', '--verify', '--quiet', `${opts.base}^{commit}`], sourceRoot, {
    timeoutMs: 10_000,
    reject: false,
  });
  const baseSha = resolved.stdout.trim();
  if (resolved.exitCode !== 0 || !baseSha) throw new Error(`--base ${opts.base} is not a commit in ${sourceRoot}`);
  const headSha = (await git(['rev-parse', 'HEAD'], sourceRoot, { timeoutMs: 10_000 })).stdout.trim();

  const stamp = replayStamp(new Date().toISOString());
  const outDir = resolve(opts.suite, REPLAY_OUT_DIR);
  const baseDir = join(outDir, `compare-${stamp}-base`);
  const stores = new Set<string>();
  onLine(`Base ${opts.base} = ${baseSha.slice(0, 10)}; head = ${headSha.slice(0, 10)}`);

  try {
    await must('git worktree add', 'git', ['worktree', 'add', '--detach', baseDir, baseSha], {
      cwd: sourceRoot,
      prefix: '',
      onLine,
    });
    await buildCli('base', baseDir, opts, true);
    await buildCli('head', sourceRoot, opts, false);

    const base = await runSide('base', baseDir, opts, stores);
    const head = await runSide('head', sourceRoot, opts, stores);
    const comparison = compareReplayRuns({
      base: { ref: opts.base, commit: baseSha, ...base },
      head: { ref: 'HEAD', commit: headSha, ...head },
    });
    return { comparison, paths: writeReplayComparison(outDir, comparison) };
  } finally {
    if (opts.keep) {
      onLine(`Kept the base worktree ${baseDir}`);
      for (const s of stores) onLine(`Kept store ${s} (remove with: sideboard replay rm ${s})`);
    } else {
      const left = await cleanUp(opts, baseDir, stores);
      if (left.length) {
        onLine('Not removed:');
        for (const p of left) onLine(`  ${p}`);
      } else {
        onLine(`Removed the base worktree and ${stores.size} replay store(s) with their workspaces.`);
      }
    }
  }
}
