/**
 * Optional shell check on a plan step. Runs in the subject worktree; exit 0
 * means the gate may stay met. Used by execute_plan so a failure stops there.
 */
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { orderTargetMatches, type OrderRow, type OrderTarget, type OrderThreadSnapshot } from './order-model.js';

export type OrderCheckResult = { ok: true } | { ok: false; reason: string };

export type OrderCheckRunner = (input: {
  command: string;
  cwd: string;
}) => OrderCheckResult;

/** Subject checkout cwd for a command check, or null when none is on disk. */
export function subjectWorktreePath(
  subject: OrderTarget,
  threads: OrderThreadSnapshot[],
): string | null {
  const live = threads.filter((thread) => thread.status !== 'archived');
  const hit =
    live.find((thread) => orderTargetMatches(subject, thread) && thread.worktreePath?.trim()) ??
    threads.find((thread) => orderTargetMatches(subject, thread) && thread.worktreePath?.trim());
  const fromThread = hit?.worktreePath?.trim();
  if (fromThread && existsSync(fromThread)) return fromThread;
  if (subject.kind === 'workspace') {
    const ref = subject.ref.trim();
    if (ref && existsSync(ref)) return ref;
  }
  return null;
}

/** Run `command` with /bin/sh in `cwd`. Exit 0 is ok. */
export function runOrderCommandCheck(input: {
  command: string;
  cwd: string;
}): OrderCheckResult {
  const command = input.command.trim();
  if (!command) return { ok: true };
  const result = spawnSync('/bin/sh', ['-c', command], {
    cwd: input.cwd,
    encoding: 'utf8',
    timeout: 120_000,
    env: process.env,
  });
  if (result.error) return { ok: false, reason: result.error.message };
  if (result.status === 0) return { ok: true };
  const detail = (result.stderr || result.stdout || '').trim().slice(0, 400);
  const exit =
    result.status == null
      ? result.signal
        ? `signal ${result.signal}`
        : 'failed'
      : `exit ${result.status}`;
  return { ok: false, reason: detail ? `${exit}: ${detail}` : exit };
}

/**
 * When a gate is otherwise met and the step names a check, run that command in
 * the subject worktree. First failure throws so execute_plan stops.
 */
export function assertOrderCommandChecks(
  rows: OrderRow[],
  threads: OrderThreadSnapshot[],
  run: OrderCheckRunner = runOrderCommandCheck,
): void {
  for (const row of rows) {
    const command = row.check?.trim();
    if (!command || !row.met) continue;
    const cwd = subjectWorktreePath(row.subject, threads);
    if (!cwd) {
      throw new Error(
        `Check failed for ${row.subjectLabel}: no subject worktree to run \`${command}\``,
      );
    }
    const result = run({ command, cwd });
    if (!result.ok) {
      throw new Error(`Check failed for ${row.subjectLabel}: ${result.reason}`);
    }
  }
}
