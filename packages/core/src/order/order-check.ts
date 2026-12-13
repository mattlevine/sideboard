/**
 * Optional plan-step checks: command (exit 0), ci-green, or review-tab
 * (optionally from a different agent harness than the writer). execute_plan
 * stops on failure.
 */
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { lastAssistantMessageText } from '../agents/message-parts.js';
import { getPrCiChecks } from '../git/worktree.js';
import { REVIEW_TAB_TITLE } from '../review/review-write-gate.js';
import { applyProjectEnvironment } from '../store/env-vars.js';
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
  agent?: string;
  acpHarness?: string;
};

export type OrderReviewTabFetcher = (input: {
  subject: OrderTarget;
  threads: OrderThreadSnapshot[];
}) => Promise<OrderReviewTabSignal | null>;

export type NormalizedOrderCheck = {
  check?: string;
  checkKind?: OrderCheckKind;
  checkDifferentHarness?: boolean;
};

/** Normalize persisted / tool check fields. Legacy string-only = command. */
export function normalizeOrderCheck(input: {
  check?: string | null;
  checkKind?: string | null;
  checkDifferentHarness?: boolean | null;
}): NormalizedOrderCheck {
  const kindRaw = input.checkKind?.trim().toLowerCase().replace(/[\s_]+/g, '-');
  let kind: OrderCheckKind | undefined;
  let check: string | undefined;
  if (kindRaw === 'ci-green' || kindRaw === 'cigreen' || kindRaw === 'ci') {
    kind = 'ci-green';
  } else if (kindRaw === 'review-tab' || kindRaw === 'reviewtab' || kindRaw === 'review') {
    kind = 'review-tab';
    check = input.check?.trim().slice(0, 500) || undefined;
  } else {
    const command = input.check?.trim().slice(0, 500) || undefined;
    if (!command) {
      return {};
    }
    const lower = command.toLowerCase();
    if (lower === 'ci-green' || lower === 'ci') kind = 'ci-green';
    else if (lower === 'review-tab' || lower === 'review') kind = 'review-tab';
    else {
      kind = 'command';
      check = command;
    }
  }
  const out: NormalizedOrderCheck = { checkKind: kind };
  if (check) out.check = check;
  if (kind === 'review-tab' && input.checkDifferentHarness === true) {
    out.checkDifferentHarness = true;
  }
  return out;
}

/** Stable harness id for writer/reviewer comparison (acp includes CLI). */
export function orderHarnessKey(input: {
  agent?: string | null;
  acpHarness?: string | null;
}): string | null {
  const agent = input.agent?.trim().toLowerCase();
  if (!agent) return null;
  if (agent !== 'acp') return agent;
  const cli = input.acpHarness?.trim().toLowerCase();
  return cli ? `acp:${cli}` : 'acp';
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

/** Live chats on the subject checkout (matched id/ref or shared worktree). */
export function subjectCheckoutThreads(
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
  return live.filter((thread) => {
    if (matched.some((row) => row.id === thread.id)) return true;
    const wt = thread.worktreePath?.trim();
    if (!wt || worktrees.size === 0) return false;
    return [...worktrees].some((path) => samePath(path, wt));
  });
}

/** Live Review-tab / review-inbox chats on the subject checkout. */
export function subjectReviewThreads(
  subject: OrderTarget,
  threads: OrderThreadSnapshot[],
): OrderThreadSnapshot[] {
  return subjectCheckoutThreads(subject, threads).filter(isReviewTabThread);
}

/** Writing agent harness on the subject checkout (non-Review chat). */
export function subjectWritingHarness(
  subject: OrderTarget,
  threads: OrderThreadSnapshot[],
): string | null {
  const writers = subjectCheckoutThreads(subject, threads).filter(
    (thread) => !isReviewTabThread(thread),
  );
  if (writers.length === 0) return null;
  // Prefer the workspace chat id when the subject is that checkout.
  const byId =
    subject.kind === 'workspace'
      ? writers.find((thread) => thread.id === subject.ref.trim())
      : undefined;
  // listThreads is newest-first; take the oldest matching writer, not a later fork.
  const matched = writers.filter((thread) => orderTargetMatches(subject, thread));
  const hit =
    byId ??
    (matched.length > 0 ? matched[matched.length - 1] : writers[writers.length - 1]);
  return hit ? orderHarnessKey(hit) : null;
}

/** Parse Approve / Approve with nits / Request changes / Needs more information. */
export function parseReviewTabOutcome(text: string): ReviewTabOutcome | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const section =
    trimmed.match(/##\s*Recommendation\b([\s\S]{0,1200})/i)?.[1]?.trim() || trimmed;
  // Verdict is the first content line (bold markdown stripped), not a later mention.
  const firstLine = section
    .split('\n')
    .map((line) => line.replace(/[*_`]/g, '').trim())
    .find(Boolean);
  const haystack = firstLine || section;
  const patterns: Array<[RegExp, ReviewTabOutcome]> = [
    [/\bApprove with nits\b/i, 'approve-with-nits'],
    [/\bNeeds more information\b/i, 'needs-more-information'],
    [/\bRequest changes\b/i, 'request-changes'],
    [/\bApprove\b/i, 'approve'],
  ];
  let best: { index: number; len: number; outcome: ReviewTabOutcome } | null = null;
  for (const [re, outcome] of patterns) {
    const match = re.exec(haystack);
    if (!match || match.index == null) continue;
    const len = match[0]?.length ?? 0;
    if (
      !best ||
      match.index < best.index ||
      (match.index === best.index && len > best.len)
    ) {
      best = { index: match.index, len, outcome };
    }
  }
  return best?.outcome ?? null;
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
  const labels: Record<ReviewTabOutcome, string> = {
    approve: 'Approve',
    'approve-with-nits': 'Approve with nits',
    'request-changes': 'Request changes',
    'needs-more-information': 'Needs more information',
  };
  return labels[outcome];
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

function signalFromReviewThread(tab: OrderThreadSnapshot): OrderReviewTabSignal {
  const full = readThread(tab.id);
  const agent = full?.agent?.trim() || tab.agent?.trim() || undefined;
  const acpHarness = full?.acpHarness?.trim() || tab.acpHarness?.trim() || undefined;
  return {
    text: lastAgentText(full?.messages),
    chatLabel: tab.title.trim() || REVIEW_TAB_TITLE,
    ...(agent ? { agent } : {}),
    ...(acpHarness ? { acpHarness } : {}),
  };
}

/** True when Review meets the required/default outcome; optional different-harness gate. */
export function summarizeReviewTab(
  signal: OrderReviewTabSignal | null,
  requiredRaw?: string | null,
  opts?: { differentHarness?: boolean; writerHarness?: string | null },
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
  } else if (outcome !== 'approve' && outcome !== 'approve-with-nits') {
    return { ok: false, reason: `${label} is ${formatReviewOutcome(outcome)}` };
  }
  if (!opts?.differentHarness) return { ok: true };
  const writer = opts.writerHarness?.trim() || null;
  if (!writer) {
    return { ok: false, reason: 'no writing agent harness on subject checkout' };
  }
  const reviewer = orderHarnessKey(signal);
  if (!reviewer) {
    return { ok: false, reason: `${label} has no agent harness` };
  }
  if (reviewer === writer) {
    return {
      ok: false,
      reason: `${label} is same harness as writer (${writer})`,
    };
  }
  return { ok: true };
}

async function defaultFetchReviewTab(input: {
  subject: OrderTarget;
  threads: OrderThreadSnapshot[];
}): Promise<OrderReviewTabSignal | null> {
  const reviews = subjectReviewThreads(input.subject, input.threads);
  if (reviews.length === 0) return null;
  const tab =
    reviews.find((thread) => thread.title.trim() === REVIEW_TAB_TITLE) ?? reviews[0]!;
  return signalFromReviewThread(tab);
}

/** Prefer an approving Review from a different harness than the writer. */
function pickDifferentHarnessReview(
  subject: OrderTarget,
  threads: OrderThreadSnapshot[],
  requiredRaw: string | null | undefined,
  writerHarness: string | null,
): OrderReviewTabSignal | null {
  const reviews = subjectReviewThreads(subject, threads);
  if (reviews.length === 0) return null;
  let sameHarness: OrderReviewTabSignal | null = null;
  let failing: OrderReviewTabSignal | null = null;
  for (const tab of reviews) {
    const signal = signalFromReviewThread(tab);
    const outcomeOnly = summarizeReviewTab(signal, requiredRaw);
    if (!outcomeOnly.ok) {
      failing ??= signal;
      continue;
    }
    const reviewer = orderHarnessKey(signal);
    if (reviewer && writerHarness && reviewer !== writerHarness) return signal;
    sameHarness ??= signal;
  }
  return sameHarness ?? failing;
}

/** Run `command` with /bin/sh in `cwd`, with that worktree's project env keys. Exit 0 is ok. */
export function runOrderCommandCheck(input: { command: string; cwd: string }): OrderCheckResult {
  const command = input.command.trim();
  if (!command) return { ok: true };
  const result = spawnSync('/bin/sh', ['-c', command], {
    cwd: input.cwd,
    encoding: 'utf8',
    timeout: 120_000,
    env: applyProjectEnvironment({ ...process.env }, input.cwd),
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

/** Run met-gate step checks; first failure throws so execute_plan stops. */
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
        // hold=start often runs before execute_plan opens the subject checkout.
        if (row.hold === 'start') continue;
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
      const different = row.checkDifferentHarness === true;
      const writerHarness = different
        ? subjectWritingHarness(row.subject, threads)
        : null;
      const signal =
        different && !opts?.fetchReviewTab
          ? pickDifferentHarnessReview(row.subject, threads, row.check, writerHarness)
          : await fetchReviewTab({ subject: row.subject, threads });
      const result = summarizeReviewTab(signal, row.check, {
        differentHarness: different,
        writerHarness,
      });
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
      // Same as command: start-hold can clear before a checkout exists.
      if (row.hold === 'start') continue;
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

