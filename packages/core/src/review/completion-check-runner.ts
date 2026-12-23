import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa, type ExecaError } from 'execa';
import { agentKindLabel } from '../agents/agent-label.js';
import {
  listUserCodexMcpNames,
  toCodexDisableUserMcpArgs,
  toCodexUnattendedAppsArgs,
} from '../agents/orch-mcp-isolation.js';
import { ensureAgentPath } from '../agents/path.js';
import { gh, git } from '../git/run.js';
import { getPrMeta, resolveDiffBaseRef } from '../git/worktree.js';
import { stripNestedElectronEnv } from '../hook/nested-electron-env.js';
import { resolveAgentExecutable } from '../store/app-settings.js';
import type { Thread } from '../types/thread.js';
import { chooseReviewAgent, reviewAuthor, type ReviewAgentRef } from './review-agent.js';

/**
 * How the completion check runs: one headless, read-only call with no
 * integrations, on a diff that is the PR's own (its base and head), and the
 * live PR it re-reads before acting on a verdict.
 */

/** Agents with a one-shot, read-only mode the check runs on. */
export const COMPLETION_CHECK_AGENTS = ['claude', 'codex'] as const;

export const CHECK_TIMEOUT_MS = 5 * 60_000;
const DIFF_TIMEOUT_MS = 30_000;

export type CompletionCheckRunner = (req: {
  checker: ReviewAgentRef;
  prompt: string;
  images: string[];
  /** Folders the checker may read (the captures). */
  readDirs: string[];
}) => Promise<string>;

export function errorText(err: unknown): string {
  const e = err as Partial<ExecaError> & { message?: string };
  if (e?.timedOut) return `The check timed out after ${CHECK_TIMEOUT_MS / 60_000} minutes.`;
  // Claude prints "Not logged in" on stdout; Codex logs progress on stderr and its error last.
  const lastLine = (out: unknown) =>
    typeof out === 'string' ? (out.trim().split('\n').pop() ?? '').trim() : '';
  const text =
    (e?.exitCode !== undefined ? lastLine(e.stderr) || lastLine(e.stdout) : '') ||
    e?.message ||
    String(err);
  return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

/**
 * argv for the isolated one-shot. Claude: Read only, no MCP (`--strict-mcp-config`
 * with no config) and, through {@link checkerEnv}, no claude.ai connectors. Codex:
 * read-only sandbox, ChatGPT Apps and plugins off, and every user MCP server off
 * (the same unattended isolation coordinators use, agents/orch-mcp-isolation.ts).
 */
export function oneShotArgs(
  agent: 'claude' | 'codex',
  opts: { images: string[]; readDirs: string[]; out: string; codexMcpNames?: string[] },
): string[] {
  if (agent === 'claude') {
    return [
      ...['-p', '--output-format', 'text', '--permission-mode', 'default', '--strict-mcp-config'],
      ...['--allowedTools', 'Read', '--disallowedTools', 'Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch'],
      ...opts.readDirs.flatMap((dir) => ['--add-dir', dir]),
    ];
  }
  return [
    'exec',
    ...opts.images.flatMap((path) => ['-i', path]),
    ...['--skip-git-repo-check', '--sandbox', 'read-only', '-c', 'approval_policy="never"'],
    ...toCodexUnattendedAppsArgs(),
    ...toCodexDisableUserMcpArgs(opts.codexMcpNames ?? []),
    ...['-o', opts.out],
  ];
}

/** The checker's env: no nested-Electron leftovers, and no claude.ai MCP connectors. */
export function checkerEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  return { ...stripNestedElectronEnv(base), ENABLE_CLAUDEAI_MCP_SERVERS: 'false' };
}

/**
 * One headless, read-only call. The prompt goes on stdin (a diff can exceed
 * argv), the cwd is an empty temp folder so no project hooks or settings load,
 * and the only readable files are the captures.
 */
export const runOneShotCheck: CompletionCheckRunner = async ({ checker, prompt, images, readDirs }) => {
  if (checker.agent !== 'claude' && checker.agent !== 'codex') {
    throw new Error(`The completion check runs on Claude Code or Codex, not ${agentKindLabel(checker.agent, checker.acpHarness)}.`);
  }
  ensureAgentPath();
  const cwd = mkdtempSync(join(tmpdir(), 'sideboard-check-'));
  const out = join(cwd, 'verdict.txt');
  try {
    const codexMcpNames = checker.agent === 'codex' ? listUserCodexMcpNames() : [];
    const args = oneShotArgs(checker.agent, { images, readDirs, out, codexMcpNames });
    const result = await execa(resolveAgentExecutable(checker.agent), args, {
      cwd,
      env: checkerEnv(),
      extendEnv: false,
      input: prompt,
      timeout: CHECK_TIMEOUT_MS,
    });
    if (checker.agent === 'codex' && existsSync(out)) return readFileSync(out, 'utf8');
    return result.stdout ?? '';
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
};

/** The PR as GitHub has it now: where it points, whether it is open, and its base and head. */
export type LivePr = { url: string; state: string; baseRefName: string; headSha: string | null };

export async function livePr(worktreePath: string, prUrl: string): Promise<LivePr | null> {
  const meta = await getPrMeta(worktreePath, prUrl).catch(() => null);
  if (!meta?.url) return null;
  return { url: meta.url, state: meta.state, baseRefName: meta.baseRefName, headSha: meta.headSha ?? null };
}

/**
 * A correction turn just pushed: GitHub can take a few seconds to move the PR's
 * head. Wait (briefly) until the PR's head is this checkout's HEAD, so the
 * re-check judges the fix, not the commit before it. Gives up quietly: a worker
 * that did not push is judged on what the PR has.
 */
export async function settlePrHead(
  cwd: string,
  prUrl: string,
  lookup: typeof livePr = livePr,
  opts: { tries?: number; delayMs?: number } = {},
): Promise<void> {
  const local = await git(['rev-parse', 'HEAD'], cwd, { reject: false });
  const head = local.exitCode === 0 ? local.stdout.trim() : '';
  if (!head) return;
  const tries = opts.tries ?? 4;
  for (let i = 0; i < tries; i++) {
    const pr = await lookup(cwd, prUrl);
    if (!pr?.headSha || pr.headSha === head) return;
    if (i < tries - 1) await new Promise((resolve) => setTimeout(resolve, opts.delayMs ?? 3_000));
  }
}

/**
 * The PR's diff: `gh pr diff`, else its own base and head (`base...headSha`) when
 * this checkout has the head commit. Never the default branch against HEAD, which
 * is the wrong diff for a stacked PR or unpushed work. After a correction, first
 * waits for GitHub to see the push ({@link settlePrHead}).
 */
export async function prDiff(
  worker: Pick<Thread, 'worktreePath' | 'repoPath'>,
  prUrl: string,
  opts: { afterCorrection?: boolean; lookup?: typeof livePr; delayMs?: number } = {},
): Promise<string> {
  const cwd = worker.worktreePath;
  const lookup = opts.lookup ?? livePr;
  if (opts.afterCorrection) await settlePrHead(cwd, prUrl, lookup, { delayMs: opts.delayMs });
  const remote = await gh(['pr', 'diff', prUrl], cwd, { reject: false, timeoutMs: DIFF_TIMEOUT_MS });
  if (remote.exitCode === 0 && remote.stdout.trim()) return remote.stdout;
  const pr = await lookup(cwd, prUrl);
  if (!pr?.baseRefName || !pr.headSha) {
    throw new Error("Could not read the PR's diff, or its base and head, from GitHub.");
  }
  const head = await git(['cat-file', '-e', `${pr.headSha}^{commit}`], cwd, { reject: false });
  if (head.exitCode !== 0) throw new Error("The PR's head commit is not in this checkout.");
  const base = await resolveDiffBaseRef(cwd, pr.baseRefName, worker.repoPath);
  const local = await git(['diff', `${base}...${pr.headSha}`], cwd, { reject: false, timeoutMs: DIFF_TIMEOUT_MS });
  if (local.exitCode !== 0) throw new Error(`Could not diff the PR's head against ${base}.`);
  return local.stdout;
}

export const oneShot = (ref: ReviewAgentRef) => (COMPLETION_CHECK_AGENTS as readonly string[]).includes(ref.agent);

/**
 * The agent Review would pick when it can run one-shot, else the one that wrote
 * the change (a check on the author's agent beats no check).
 */
export async function chooseChecker(worker: Thread, chats: Thread[]): Promise<ReviewAgentRef> {
  const reviewer = await chooseReviewAgent(worker, chats);
  return reviewer && oneShot(reviewer) ? reviewer : reviewAuthor(worker, chats);
}
