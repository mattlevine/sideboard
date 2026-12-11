/**
 * Replay tasks: real tasks from a repo's merged history, each pinned to the
 * commit before the fix, with a shell check that passes only when the work is
 * done. `sideboard replay run` sends the prompt to one or more agents and runs
 * the check in each agent's workspace. See docs/system/architecture.md.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const REPLAY_TASK_KINDS = ['bug-fix', 'ui', 'docs', 'orchestration'] as const;
export type ReplayTaskKind = (typeof REPLAY_TASK_KINDS)[number];

export interface ReplayTask {
  /** Matches the file name: `replay/tasks/<id>.json`. */
  id: string;
  kind: ReplayTaskKind;
  /** Full or abbreviated commit the workspace starts from (the commit before the real fix). */
  baseCommit: string;
  /** Sent as the first prompt, unchanged. */
  prompt: string;
  /**
   * Shell command run in the agent's workspace after the turn. Exit 0 = pass.
   * Runs with `SIDEBOARD_REPLAY_DIR` (the suite's `replay/` folder) in its env.
   */
  check: string;
  /** Seconds the agent turn may take before the run counts as a fail. */
  timeout: number;
  /** Seconds the check may take. Default {@link DEFAULT_CHECK_TIMEOUT_S}. */
  checkTimeout?: number;
  /** Where the task came from (merged PR, fix commit). Not sent to the agent. */
  source?: { pr?: number; fixCommit?: string; note?: string };
}

export const DEFAULT_CHECK_TIMEOUT_S = 600;
export const REPLAY_TASKS_DIR = join('replay', 'tasks');

const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const COMMIT_RE = /^[0-9a-f]{7,40}$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function positiveNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

/**
 * Validate one parsed task file. Throws one error naming every problem, so a
 * bad task fails before any agent quota is spent.
 */
export function parseReplayTask(raw: unknown, fileId?: string): ReplayTask {
  const where = fileId ? `replay task ${fileId}` : 'replay task';
  if (!isRecord(raw)) throw new Error(`${where}: expected a JSON object`);
  const problems: string[] = [];
  const { id, kind, baseCommit, prompt, check, timeout, checkTimeout, source } = raw;

  if (!nonEmptyString(id) || !ID_RE.test(id)) {
    problems.push('id must be lowercase letters, digits, and dashes');
  } else if (fileId && id !== fileId) {
    problems.push(`id "${id}" does not match the file name "${fileId}.json"`);
  }
  if (!REPLAY_TASK_KINDS.includes(kind as ReplayTaskKind)) {
    problems.push(`kind must be one of ${REPLAY_TASK_KINDS.join(', ')}`);
  }
  if (!nonEmptyString(baseCommit) || !COMMIT_RE.test(baseCommit)) {
    problems.push('baseCommit must be a commit sha (7–40 hex characters), not a branch');
  }
  if (!nonEmptyString(prompt)) problems.push('prompt is required');
  if (!nonEmptyString(check)) problems.push('check is required');
  if (!positiveNumber(timeout)) problems.push('timeout must be a positive number of seconds');
  if (checkTimeout !== undefined && !positiveNumber(checkTimeout)) {
    problems.push('checkTimeout must be a positive number of seconds');
  }
  if (source !== undefined && !isRecord(source)) problems.push('source must be an object');

  if (problems.length) throw new Error(`${where}: ${problems.join('; ')}`);
  return {
    id: id as string,
    kind: kind as ReplayTaskKind,
    baseCommit: baseCommit as string,
    prompt: prompt as string,
    check: check as string,
    timeout: timeout as number,
    ...(checkTimeout !== undefined ? { checkTimeout: checkTimeout as number } : {}),
    ...(source !== undefined ? { source: source as ReplayTask['source'] } : {}),
  };
}

/** Every `*.json` in `dir`, sorted by id. Throws on the first invalid file. */
export function loadReplayTasks(dir: string): ReplayTask[] {
  if (!existsSync(dir)) throw new Error(`No replay tasks folder at ${dir}`);
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((file) => {
      const fileId = file.slice(0, -'.json'.length);
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      } catch (err) {
        throw new Error(
          `replay task ${fileId}: invalid JSON (${err instanceof Error ? err.message : String(err)})`,
        );
      }
      return parseReplayTask(raw, fileId);
    });
}

/** Keep `ids` in the order given; no ids = every task. Unknown ids throw. */
export function selectReplayTasks(tasks: ReplayTask[], ids?: string[]): ReplayTask[] {
  const wanted = (ids ?? []).map((s) => s.trim()).filter(Boolean);
  if (!wanted.length) return tasks;
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const missing = wanted.filter((id) => !byId.has(id));
  if (missing.length) {
    throw new Error(
      `Unknown replay task: ${missing.join(', ')}. Known: ${tasks.map((t) => t.id).join(', ') || '(none)'}`,
    );
  }
  return wanted.map((id) => byId.get(id)!);
}
