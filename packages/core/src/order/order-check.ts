/**
 * Optional checks on a plan step. A command must exit 0 in the subject
 * worktree; ci-green requires the subject PR's CI to be green. Used by
 * execute_plan so a failure stops there.
 */
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { getPrCiChecks } from '../git/worktree.js';
import type { PrCheckRun } from '../types/thread.js';
import {
  orderPrNumber,
  orderTargetMatches,
  type OrderCheckKind,
  type OrderRow,
  type OrderTarget,
  type OrderThreadSnapshot,
} from './order-model.js';

export type { OrderCheckKind };

export type OrderCheckResult = { ok: true } | { ok: false; reason: string };

export type OrderCheckRunner = (input: {
  command: string;
  cwd: string;
}) => OrderCheckResult;

export type OrderCiCheckFetcher = (input: {
  cwd: string;
  selector: string;
}) => Promise<PrCheckRun[] | null>;

/** Normalize persisted / tool check fields. Legacy string-only = command. */
export function normalizeOrderCheck(input: {
  check?: string | null;
  checkKind?: string | null;
}): { check?: string; checkKind?: OrderCheckKind } {
  const kindRaw = input.checkKind?.trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (kindRaw === 'ci-green' || kindRaw === 'cigreen' || kindRaw === 'ci') {
    return { checkKind: 'ci-green' };
  }
  const command = input.check?.trim().slice(0, 500) || undefined;
  if (!command) return {};
  if (command.toLowerCase() === 'ci-green' || command.toLowerCase() === 'ci') {
    return { checkKind: 'ci-green' };
  }
  return { check: command, checkKind: 'command' };
}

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

/** Repo or worktree cwd for subject PR CI, preferring a live checkout. */
export function subjectPrCheckCwd(
  subject: OrderTarget,
  threads: OrderThreadSnapshot[],
): string | null {
  const wt = subjectWorktreePath(subject, threads);
  if (wt) return wt;
  const live = threads.filter((thread) => thread.status !== 'archived');
  const hit =
    live.find((thread) => orderTargetMatches(subject, thread)) ??
    threads.find((thread) => orderTargetMatches(subject, thread));
  const repo = hit?.repoPath?.trim() || subject.repoPath?.trim();
  if (repo && existsSync(repo)) return repo;
  return null;
}

/** PR number for the subject step (explicit pr target or linked checkout). */
export function subjectPrSelector(
  subject: OrderTarget,
  threads: OrderThreadSnapshot[],
): string | null {
  if (subject.kind === 'pr') {
    const n = Number(subject.ref);
    return Number.isInteger(n) && n >= 1 ? String(n) : null;
  }
  const live = threads.filter((thread) => thread.status !== 'archived');
  const hit =
    live.find((thread) => orderTargetMatches(subject, thread)) ??
    threads.find((thread) => orderTargetMatches(subject, thread));
  if (!hit) return null;
  const n = orderPrNumber(hit);
  return n ? String(n) : null;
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

/** True when every CI row is pass/skip/cancel (no fail or pending). */
export function summarizeCiGreen(checks: PrCheckRun[] | null): OrderCheckResult {
  if (checks == null) {
    return { ok: false, reason: 'no PR checks available' };
  }
  const ci = checks.filter((row) => !row.kind || row.kind === 'ci');
  const failed = ci.find((row) => row.bucket === 'fail');
  if (failed) {
    const state = failed.state?.trim() || 'failed';
    return { ok: false, reason: `${failed.name} ${state}` };
  }
  const pending = ci.find((row) => row.bucket === 'pending');
  if (pending) {
    const state = pending.state?.trim() || 'pending';
    return { ok: false, reason: `${pending.name} ${state}` };
  }
  return { ok: true };
}

async function defaultFetchCi(input: {
  cwd: string;
  selector: string;
}): Promise<PrCheckRun[] | null> {
  return getPrCiChecks(input.cwd, input.selector);
}

/**
 * When a gate is otherwise met and the step names a check, run it. First
 * failure throws so execute_plan stops. Command checks are sync; ci-green
 * uses getPrCiChecks (injectable for tests).
 */
export async function assertOrderStepChecks(
  rows: OrderRow[],
  threads: OrderThreadSnapshot[],
  opts?: {
    runCommand?: OrderCheckRunner;
    fetchCi?: OrderCiCheckFetcher;
  },
): Promise<void> {
  const run = opts?.runCommand ?? runOrderCommandCheck;
  const fetchCi = opts?.fetchCi ?? defaultFetchCi;
  for (const row of rows) {
    if (!row.met) continue;
    const kind = row.checkKind ?? (row.check?.trim() ? 'command' : undefined);
    if (!kind) continue;
    if (kind === 'command') {
      const command = row.check?.trim();
      if (!command) continue;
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
      continue;
    }
    const selector = subjectPrSelector(row.subject, threads);
    if (!selector) {
      throw new Error(
        `Check failed for ${row.subjectLabel}: no subject PR for ci-green`,
      );
    }
    const cwd = subjectPrCheckCwd(row.subject, threads);
    if (!cwd) {
      throw new Error(
        `Check failed for ${row.subjectLabel}: no subject repo to read PR ${selector} checks`,
      );
    }
    const checks = await fetchCi({ cwd, selector });
    const result = summarizeCiGreen(checks);
    if (!result.ok) {
      throw new Error(`Check failed for ${row.subjectLabel}: ${result.reason}`);
    }
  }
}

/** @deprecated Prefer {@link assertOrderStepChecks}. */
export function assertOrderCommandChecks(
  rows: OrderRow[],
  threads: OrderThreadSnapshot[],
  run: OrderCheckRunner = runOrderCommandCheck,
): void {
  for (const row of rows) {
    const command = row.check?.trim();
    if (!command || row.checkKind === 'ci-green' || !row.met) continue;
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
