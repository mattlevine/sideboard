import { execa } from 'execa';
import { ensureAgentPath } from '../agents/path.js';

/**
 * Where a mirror git command runs. The store is always the repository
 * (`GIT_DIR`), so the store's config is what git reads and a checkout's hooks,
 * filters and monitors never run inside a step that can see the store
 * (docs/system/self-hosted-cloud.md §25.1, "How R1 holds when a snapshot is
 * taken"). `borrow` names other object directories git may read while the
 * command runs; nothing is ever written to them.
 */
export interface GitCtx {
  /** Empty runs git with no repository set (`init`, `bundle` against a file). */
  gitDir: string;
  workTree?: string;
  indexFile?: string;
  borrow?: string[];
}

export interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface GitOpts {
  input?: string | Uint8Array;
  inputFile?: string;
  reject?: boolean;
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
}

/** Fixed, so the same content gives the same ids on both sides. */
export const MIRROR_IDENTITY = {
  GIT_AUTHOR_NAME: 'sideboard mirror',
  GIT_AUTHOR_EMAIL: 'mirror@sideboard.invalid',
  GIT_AUTHOR_DATE: '1000000000 +0000',
  GIT_COMMITTER_NAME: 'sideboard mirror',
  GIT_COMMITTER_EMAIL: 'mirror@sideboard.invalid',
  GIT_COMMITTER_DATE: '1000000000 +0000',
} as const;

function baseEnv(ctx: GitCtx, extra?: Record<string, string>): Record<string, string> {
  ensureAgentPath();
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    // A parent's GIT_DIR, GIT_INDEX_FILE and friends must never steer a mirror command.
    if (v != null && !k.startsWith('GIT_')) env[k] = v;
  }
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  if (ctx.gitDir) env.GIT_DIR = ctx.gitDir;
  if (ctx.workTree) env.GIT_WORK_TREE = ctx.workTree;
  if (ctx.indexFile) env.GIT_INDEX_FILE = ctx.indexFile;
  if (ctx.borrow?.length) {
    env.GIT_OBJECT_DIRECTORY = `${ctx.gitDir}/objects`;
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = ctx.borrow.join(':');
  }
  return { ...env, ...extra };
}

export async function mgit(ctx: GitCtx, args: string[], opts: GitOpts = {}): Promise<GitResult> {
  const result = await execa('git', ['--no-pager', ...args], {
    cwd: opts.cwd ?? ctx.workTree ?? (ctx.gitDir || undefined),
    env: baseEnv(ctx, opts.env),
    extendEnv: false,
    reject: false,
    stripFinalNewline: false,
    ...(opts.input !== undefined ? { input: opts.input } : {}),
    ...(opts.inputFile ? { inputFile: opts.inputFile } : {}),
    ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}),
  });
  const out: GitResult = {
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
    exitCode: result.exitCode ?? (result.failed ? 1 : 0),
  };
  if ((opts.reject ?? true) && out.exitCode !== 0) {
    throw new Error(`git ${args.slice(0, 3).join(' ')} failed (${out.exitCode}): ${out.stderr.trim()}`);
  }
  return out;
}

/** stdout as bytes (blob contents). */
export async function mgitBytes(ctx: GitCtx, args: string[], opts: GitOpts = {}): Promise<Buffer> {
  const result = await execa('git', ['--no-pager', ...args], {
    cwd: opts.cwd ?? ctx.workTree ?? (ctx.gitDir || undefined),
    env: baseEnv(ctx, opts.env),
    extendEnv: false,
    reject: false,
    encoding: 'buffer',
    stripFinalNewline: false,
    ...(opts.input !== undefined ? { input: opts.input } : {}),
  });
  if ((opts.reject ?? true) && (result.exitCode ?? 1) !== 0) {
    throw new Error(
      `git ${args.slice(0, 3).join(' ')} failed (${result.exitCode}): ${Buffer.from(result.stderr as Uint8Array).toString().trim()}`,
    );
  }
  return Buffer.from(result.stdout as Uint8Array);
}

/** First line of stdout, trimmed. */
export async function mgitLine(ctx: GitCtx, args: string[], opts: GitOpts = {}): Promise<string> {
  return (await mgit(ctx, args, opts)).stdout.trim();
}

export const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
export const isSha = (s: string): boolean => SHA.test(s);

export function splitNul(text: string): string[] {
  const parts = text.split('\0');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
}
