/**
 * Optional checks on a plan step. A command must exit 0 in the subject
 * worktree; ci-green requires the subject PR's CI to be green; review-tab
 * requires a Review tab / sibling review chat to approve. Used by
 * execute_plan so a failure stops there.
 */
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { lastAssistantMessageText } from '../agents/message-parts.js';
import { getPrCiChecks } from '../git/worktree.js';
import { REVIEW_TAB_TITLE } from '../review/review-write-gate.js';
import { readThread } from '../store/thread-store.js';
import type { PrCheckRun, ThreadMessage } from '../types/thread.js';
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

/** Sideboard Review recommendation vocabulary (from the Review tab chat). */
export type ReviewTabOutcome =
  | 'approve'
  | 'approve-with-nits'
  | 'request-changes'
  | 'needs-more-information';

export type OrderReviewTabSignal = {
  text: string;
  chatLabel: string;
};

export type OrderReviewTabFetcher = (input: {
  subject: OrderTarget;
  threads: OrderThreadSnapshot[];
}) => Promise<OrderReviewTabSignal | null>;

/** Normalize persisted / tool check fields. Legacy string-only = command. */
export function normalizeOrderCheck(input: {
  check?: string | null;
  checkKind?: string | null;
}): { check?: string; checkKind?: OrderCheckKind } {
  const kindRaw = input.checkKind?.trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (kindRaw === 'ci-green' || kindRaw === 'cigreen' || kindRaw === 'ci') {
    return { checkKind: 'ci-green' };
  }
  if (kindRaw === 'review-tab' || kindRaw === 'reviewtab' || kindRaw === 'review') {
    const named = input.check?.trim().slice(0, 500) || undefined;
    return named ? { check: named, checkKind: 'review-tab' } : { checkKind: 'review-tab' };
  }
  const command = input.check?.trim().slice(0, 500) || undefined;
  if (!command) return {};
  const lower = command.toLowerCase();
  if (lower === 'ci-green' || lower === 'ci') {
    return { checkKind: 'ci-green' };
  }
  if (lower === 'review-tab' || lower === 'review') {
    return { checkKind: 'review-tab' };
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

function samePath(a: string, b: string): boolean {
  return a.trim().replace(/\/+$/, '') === b.trim().replace(/\/+$/, '');
}

/** Review tab title, or a PR-source review-inbox chat on the checkout. */
export function isReviewTabThread(
  thread: Pick<OrderThreadSnapshot, 'title' | 'sourceType'>,
): boolean {
  return thread.title.trim() === REVIEW_TAB_TITLE || thread.sourceType === 'pr';
}

/** Live Review-tab / review-inbox chats on the subject checkout. */
export function subjectReviewThreads(
  subject: OrderTarget,
  threads: OrderThreadSnapshot[],
): OrderThreadSnapshot[] {
  const live = threads.filter((thread) => thread.status !== 'archived');
  const matched = live.filter((thread) => orderTargetMatches(subject, thread));
  const worktrees = new Set<string>();
  for (const thread of matched) {
    const wt = thread.worktreePath?.trim();
    if (wt) worktrees.add(wt.replace(/\/+$/, ''));
  }
  if (subject.kind === 'workspace') {
    const ref = subject.ref.trim().replace(/\/+$/, '');
    if (ref) worktrees.add(ref);
  }
  const onCheckout = live.filter((thread) => {
    if (matched.some((row) => row.id === thread.id)) return true;
    const wt = thread.worktreePath?.trim();
    if (!wt || worktrees.size === 0) return false;
    return [...worktrees].some((path) => samePath(path, wt));
  });
  return onCheckout.filter(isReviewTabThread);
}

/** Parse Approve / Approve with nits / Request changes / Needs more information. */
export function parseReviewTabOutcome(text: string): ReviewTabOutcome | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const section =
    trimmed.match(/##\s*Recommendation\b([\s\S]{0,1200})/i)?.[1]?.trim() || trimmed;
  const patterns: Array<[RegExp, ReviewTabOutcome]> = [
    [/\bApprove with nits\b/i, 'approve-with-nits'],
    [/\bNeeds more information\b/i, 'needs-more-information'],
    [/\bRequest changes\b/i, 'request-changes'],
    [/\bApprove\b/i, 'approve'],
  ];
  for (const [re, outcome] of patterns) {
    if (re.test(section)) return outcome;
  }
  return null;
}

export function normalizeReviewTabOutcome(
  raw: string | null | undefined,
): ReviewTabOutcome | null {
  const s = raw?.trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (!s) return null;
  if (s === 'approve' || s === 'approved') return 'approve';
  if (s === 'approve-with-nits' || s === 'approvewithnits' || s === 'nits') {
    return 'approve-with-nits';
  }
  if (s === 'request-changes' || s === 'requestchanges' || s === 'changes') {
    return 'request-changes';
  }
  if (
    s === 'needs-more-information' ||
    s === 'needsmoreinformation' ||
    s === 'needs-info' ||
    s === 'info'
  ) {
    return 'needs-more-information';
  }
  return null;
}

function formatReviewOutcome(outcome: ReviewTabOutcome): string {
  switch (outcome) {
    case 'approve':
      return 'Approve';
    case 'approve-with-nits':
      return 'Approve with nits';
    case 'request-changes':
      return 'Request changes';
    case 'needs-more-information':
      return 'Needs more information';
  }
}

function lastAgentText(messages: ThreadMessage[] | undefined): string {
  if (!messages?.length) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.role !== 'agent') continue;
    const text = (lastAssistantMessageText(message.parts) || message.text || '').trim();
    if (text) return text;
  }
  return '';
}

/** True when the Review tab signal meets the required (or default approving) outcome. */
export function summarizeReviewTab(
  signal: OrderReviewTabSignal | null,
  requiredRaw?: string | null,
): OrderCheckResult {
  if (!signal) {
    return { ok: false, reason: 'no Review tab on subject checkout' };
  }
  const label = signal.chatLabel.trim() || REVIEW_TAB_TITLE;
  const outcome = parseReviewTabOutcome(signal.text);
  if (!outcome) {
    return { ok: false, reason: `${label} has no recommendation yet` };
  }
  const required = normalizeReviewTabOutcome(requiredRaw);
  if (required) {
    if (outcome !== required) {
      return {
        ok: false,
        reason: `${label} is ${formatReviewOutcome(outcome)} (need ${formatReviewOutcome(required)})`,
      };
    }
    return { ok: true };
  }
  if (outcome === 'approve' || outcome === 'approve-with-nits') return { ok: true };
  return { ok: false, reason: `${label} is ${formatReviewOutcome(outcome)}` };
}

async function defaultFetchReviewTab(input: {
  subject: OrderTarget;
  threads: OrderThreadSnapshot[];
}): Promise<OrderReviewTabSignal | null> {
  const reviews = subjectReviewThreads(input.subject, input.threads);
  if (reviews.length === 0) return null;
  const tab =
    reviews.find((thread) => thread.title.trim() === REVIEW_TAB_TITLE) ?? reviews[0]!;
  const full = readThread(tab.id);
  const text = lastAgentText(full?.messages);
  return { text, chatLabel: tab.title.trim() || REVIEW_TAB_TITLE };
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
 * and review-tab use injectable fetchers for tests.
 */
export async function assertOrderStepChecks(
  rows: OrderRow[],
  threads: OrderThreadSnapshot[],
  opts?: {
    runCommand?: OrderCheckRunner;
    fetchCi?: OrderCiCheckFetcher;
    fetchReviewTab?: OrderReviewTabFetcher;
  },
): Promise<void> {
  const run = opts?.runCommand ?? runOrderCommandCheck;
  const fetchCi = opts?.fetchCi ?? defaultFetchCi;
  const fetchReviewTab = opts?.fetchReviewTab ?? defaultFetchReviewTab;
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
    if (kind === 'review-tab') {
      const signal = await fetchReviewTab({ subject: row.subject, threads });
      const result = summarizeReviewTab(signal, row.check);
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
    if (
      !command ||
      row.checkKind === 'ci-green' ||
      row.checkKind === 'review-tab' ||
      !row.met
    ) {
      continue;
    }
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
