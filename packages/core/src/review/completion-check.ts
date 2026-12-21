import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa, type ExecaError } from 'execa';
import { agentKindLabel } from '../agents/agent-label.js';
import { ensureAgentPath } from '../agents/path.js';
import { isReviewChat } from '../board/attention.js';
import { EVIDENCE_DIR, listEvidencePairs, type EvidencePair } from '../computer-use/evidence.js';
import { samePrIdentity } from '../git/pr-merge-archive.js';
import { gh, git } from '../git/run.js';
import { resolveDefaultBranch, resolveDiffBaseRef } from '../git/worktree.js';
import { stripNestedElectronEnv } from '../hook/nested-electron-env.js';
import { resolveAgentExecutable } from '../store/app-settings.js';
import { isOrchestratorThread } from '../store/global-workspace.js';
import { readThread, updateThread } from '../store/thread-store.js';
import { threadsSharingWorktree } from '../threads/chat-tabs.js';
import { isCowboyThread, isPrimaryCheckoutThread } from '../threads/cowboy.js';
import type { CompletionCheck } from '../types/completion-check.js';
import type { Thread } from '../types/thread.js';
import { isGlobalThread } from '../store/orchestrator-thread.js';
import { readTaskBrief } from './request-review.js';
import { chooseReviewAgent, reviewAuthor, type ReviewAgentRef } from './review-agent.js';

/**
 * Completion check (ROADMAP Now 4, "Proof on every change"). When a workspace
 * with a brief (`.context/brief.md`) first gets a PR, one checker reads the
 * brief's Done-when, the PR diff, and the before/after captures, and answers
 * met or not met with each miss. Misses go back to the worker as a turn, at
 * most {@link COMPLETION_SEND_BACK_LIMIT} times per PR; the worker's next
 * finished turn re-checks. After the last send-back a miss stops at `limit`
 * for the person.
 *
 * The check is one headless, read-only call on the agent Review would use
 * ({@link chooseReviewAgent}), not a chat: no tab, no session, no tools beyond
 * reading the captures. It is not a review: style and scope stay with
 * request_review.
 */

/** Turns a PR's misses may go back to its worker. The next miss stops at `limit`. */
export const COMPLETION_SEND_BACK_LIMIT = 2;

/** First words of a send-back turn. */
export const SEND_BACK_LEAD = 'Completion check:';

/** Agents with a one-shot, read-only mode the check runs on. */
export const COMPLETION_CHECK_AGENTS = ['claude', 'codex'] as const;

const CHECK_TIMEOUT_MS = 5 * 60_000;
const DIFF_TIMEOUT_MS = 30_000;
const DIFF_MAX_CHARS = 60_000;
const BRIEF_MAX_CHARS = 8_000;
const MAX_MISSES = 8;
const MISS_MAX_CHARS = 400;
/** A `checking` record older than this was cut off by a quit; a new PR sync starts it again. */
const STALE_CHECKING_MS = 15 * 60_000;
/** Newest capture pairs the checker looks at. */
const EVIDENCE_PAIRS = 3;

export type CompletionCriteria = { source: 'done-when' | 'goal'; text: string };

export type CompletionVerdict = { met: boolean; misses: string[] };

const HEADING_RE = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const LABEL_RE = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?([A-Za-z][A-Za-z -]{0,30}?)(?:\*\*|__)?\s*:(?:\*\*|__)?\s*(.*)$/;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s/;
const DONE_WHEN_RE = /^(?:done[- ]?when|definition of done|acceptance criteria)$/i;
const GOAL_RE = /^goal$/i;

function headingName(line: string): string | null {
  const m = HEADING_RE.exec(line);
  return m ? m[1]!.replace(/[*_:]/g, '').trim() : null;
}

/** A `## Name` section, or a `Name:` paragraph (with any list under it). */
function briefSection(brief: string, name: RegExp): string | null {
  const lines = brief.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const heading = headingName(lines[i]!);
    if (heading !== null) {
      if (!name.test(heading)) continue;
      const out: string[] = [];
      for (let j = i + 1; j < lines.length && headingName(lines[j]!) === null; j++) out.push(lines[j]!);
      return out.join('\n').trim() || null;
    }
    const label = LABEL_RE.exec(lines[i]!);
    if (!label || !name.test(label[1]!.trim())) continue;
    const out = label[2]!.trim() ? [label[2]!] : [];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]!;
      if (headingName(line) !== null) break;
      if (!line.trim()) {
        const next = lines.slice(j + 1).find((l) => l.trim());
        if (out.length > 0 && !(next && LIST_ITEM_RE.test(next))) break;
        continue;
      }
      if (!LIST_ITEM_RE.test(line) && LABEL_RE.test(line)) break;
      out.push(line);
    }
    return out.join('\n').trim() || null;
  }
  return null;
}

/** What the check judges against: the brief's Done-when, else its Goal, else the whole brief. */
export function completionCriteria(brief: string): CompletionCriteria {
  const doneWhen = briefSection(brief, DONE_WHEN_RE);
  if (doneWhen) return { source: 'done-when', text: doneWhen };
  return { source: 'goal', text: briefSection(brief, GOAL_RE) ?? brief.trim() };
}

function clip(text: string, max: number): { text: string; clipped: boolean } {
  return text.length > max
    ? { text: `${text.slice(0, max)}\n…(truncated)`, clipped: true }
    : { text, clipped: false };
}

/** The checker's instructions, then the inputs. */
export function completionCheckPrompt(input: {
  brief: string;
  criteria: CompletionCriteria;
  diff: string;
  /** Absolute capture paths per pair, newest first. */
  captures: { label: string; before: string | null; after: string | null }[];
}): string {
  const section = input.criteria.source === 'done-when' ? 'DONE WHEN' : 'GOAL';
  const diff = clip(input.diff.trim() || '(empty)', DIFF_MAX_CHARS);
  const parts = [
    `Check one pull request against what its task says done means: ${section} below. Use only these inputs, and open the capture images listed.`,
    `A miss is a requirement in ${section} that the change does not meet. Write each miss as one specific sentence the author can act on. Do not report style, or anything ${section} does not ask.`,
    'Reply with only JSON: {"met": true or false, "misses": ["..."]}',
    '',
    `${section}:`,
    input.criteria.text,
  ];
  if (input.criteria.source === 'done-when') {
    parts.push('', 'BRIEF:', clip(input.brief, BRIEF_MAX_CHARS).text);
  }
  parts.push('', 'CAPTURES (before/after images of the app window):');
  if (input.captures.length === 0) parts.push('none');
  for (const c of input.captures) {
    parts.push(`- ${c.label}: before ${c.before ?? 'not captured'}; after ${c.after ?? 'not captured'}`);
  }
  parts.push(
    '',
    diff.clipped
      ? 'DIFF (truncated: a requirement whose change may be in the cut part is not a miss):'
      : 'DIFF:',
    diff.text,
  );
  return parts.join('\n');
}

function normalizeVerdict(raw: unknown): CompletionVerdict | null {
  if (!raw || typeof raw !== 'object') return null;
  const { met, misses } = raw as { met?: unknown; misses?: unknown };
  if (typeof met !== 'boolean') return null;
  if (met) return { met: true, misses: [] };
  const list = (Array.isArray(misses) ? misses : [])
    .filter((m): m is string => typeof m === 'string')
    .map((m) => m.trim().replace(/\s+/g, ' '))
    .filter(Boolean)
    .slice(0, MAX_MISSES)
    .map((m) => (m.length > MISS_MAX_CHARS ? `${m.slice(0, MISS_MAX_CHARS - 1)}…` : m));
  // A "not met" with nothing specific cannot go back to the worker.
  return list.length > 0 ? { met: false, misses: list } : null;
}

/** The last `{"met": …}` object in the checker's reply, or null when there is none. */
export function parseCompletionVerdict(text: string): CompletionVerdict | null {
  const starts = [...text.matchAll(/\{\s*"(?:met|misses)"\s*:/g)].map((m) => m.index!);
  for (const start of starts.reverse()) {
    for (let end = text.indexOf('}', start); end !== -1; end = text.indexOf('}', end + 1)) {
      try {
        const verdict = normalizeVerdict(JSON.parse(text.slice(start, end + 1)));
        if (verdict) return verdict;
        break;
      } catch {
        // not a whole object yet: extend to the next `}`
      }
    }
  }
  return null;
}

/**
 * Apply a verdict. Met ends it. Not met goes back to the worker while send-backs
 * remain; after the last one it stops at `limit` for the person.
 */
export function nextCompletionCheck(
  prev: CompletionCheck,
  verdict: CompletionVerdict,
  at: string,
): { record: CompletionCheck; sendBack: string[] | null } {
  const base = { ...prev, sendBackLimit: COMPLETION_SEND_BACK_LIMIT, attempts: prev.attempts + 1, error: null, at };
  if (verdict.met) return { record: { ...base, status: 'met', misses: [] }, sendBack: null };
  if (prev.sendBacks >= COMPLETION_SEND_BACK_LIMIT) {
    return { record: { ...base, status: 'limit', misses: verdict.misses }, sendBack: null };
  }
  return {
    record: {
      ...base,
      status: 'sent_back',
      misses: verdict.misses,
      sendBacks: prev.sendBacks + 1,
      sentAt: at,
    },
    sendBack: verdict.misses,
  };
}

/** The turn that carries misses back to the worker. */
export function sendBackPrompt(misses: string[], sendBack: number): string {
  return [
    `${SEND_BACK_LEAD} this PR does not yet meet the Done-when in .context/brief.md (send-back ${sendBack} of ${COMPLETION_SEND_BACK_LIMIT}).`,
    ...misses.map((m) => `- ${m}`),
    'Fix these and push. Sideboard checks again when this turn ends.',
  ].join('\n');
}

/** A new PR (or a check a quit cut off) starts a check; the same PR does not. */
export function shouldStartCompletionCheck(
  prev: CompletionCheck | null | undefined,
  prUrl: string,
  nowMs: number,
): boolean {
  if (!prUrl.trim()) return false;
  if (!prev || !samePrIdentity(prev.prUrl, prUrl)) return true;
  return prev.status === 'checking' && nowMs - Date.parse(prev.at) > STALE_CHECKING_MS;
}

/**
 * After a send-back, the worker's first finished turn that started after it
 * re-checks. A turn already running when the misses were queued does not.
 */
export function shouldRecheckAfterTurn(
  thread: Pick<Thread, 'id' | 'messages' | 'queue' | 'completionCheck'>,
): boolean {
  const check = thread.completionCheck;
  if (!check || check.status !== 'sent_back' || check.workerThreadId !== thread.id) return false;
  const sentAt = check.sentAt;
  if (!sentAt) return false;
  if ((thread.queue ?? []).some((q) => q.startsWith(SEND_BACK_LEAD))) return false;
  return (thread.messages ?? []).some((m) => m.role === 'user' && m.ts >= sentAt);
}

/** The chat that owns the PR in this checkout: never a Review tab or an orchestrator. */
export function completionWorker(chats: Thread[], from: Thread): Thread | null {
  const pool = chats.some((t) => t.id === from.id) ? chats : [from, ...chats];
  const eligible = pool.filter(
    (t) => t.status !== 'archived' && !isReviewChat(t) && !isOrchestratorThread(t),
  );
  const ownerId = from.prOwnerThreadId?.trim();
  return (
    (ownerId ? eligible.find((t) => t.id === ownerId) : undefined) ??
    eligible.find((t) => t.parentThreadId) ??
    eligible.find((t) => t.id === from.id) ??
    eligible[0] ??
    null
  );
}

export type CompletionCheckRunner = (req: {
  checker: ReviewAgentRef;
  prompt: string;
  images: string[];
  /** Folders the checker may read (the captures). */
  readDirs: string[];
}) => Promise<string>;

export interface CompletionCheckDeps {
  /** Queue a turn on the worker (`followUp: 'queue'`: never steer a running turn). */
  send: (threadId: string, prompt: string) => Promise<unknown>;
  run?: CompletionCheckRunner;
  diff?: (worker: Thread, prUrl: string) => Promise<string>;
  checker?: (worker: Thread, chats: Thread[]) => Promise<ReviewAgentRef>;
  now?: () => Date;
}

function errorText(err: unknown): string {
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
 * One headless, read-only call. The prompt goes on stdin (a diff can exceed
 * argv), the cwd is an empty temp folder so no project hooks or settings load,
 * and the only readable files are the captures.
 */
export const runOneShotCheck: CompletionCheckRunner = async ({ checker, prompt, images, readDirs }) => {
  ensureAgentPath();
  const cwd = mkdtempSync(join(tmpdir(), 'sideboard-check-'));
  const env = stripNestedElectronEnv(process.env);
  try {
    if (checker.agent === 'claude') {
      const args = ['-p', '--output-format', 'text', '--permission-mode', 'default', '--strict-mcp-config'];
      args.push('--allowedTools', 'Read', '--disallowedTools', 'Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch');
      args.push(...readDirs.flatMap((dir) => ['--add-dir', dir]));
      const out = await execa(resolveAgentExecutable('claude'), args, {
        cwd,
        env,
        input: prompt,
        timeout: CHECK_TIMEOUT_MS,
      });
      return out.stdout ?? '';
    }
    if (checker.agent === 'codex') {
      const last = join(cwd, 'verdict.txt');
      const args = ['exec', ...images.flatMap((path) => ['-i', path]), '--skip-git-repo-check'];
      args.push('--sandbox', 'read-only', '-c', 'approval_policy="never"', '-o', last);
      const out = await execa(resolveAgentExecutable('codex'), args, {
        cwd,
        env,
        input: prompt,
        timeout: CHECK_TIMEOUT_MS,
      });
      return existsSync(last) ? readFileSync(last, 'utf8') : (out.stdout ?? '');
    }
    throw new Error(`The completion check runs on Claude Code or Codex, not ${agentKindLabel(checker.agent, checker.acpHarness)}.`);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
};

/** The PR's diff from GitHub, else the branch against its base locally. */
async function prDiff(worker: Thread, prUrl: string): Promise<string> {
  const remote = await gh(['pr', 'diff', prUrl], worker.worktreePath, {
    reject: false,
    timeoutMs: DIFF_TIMEOUT_MS,
  });
  if (remote.exitCode === 0 && remote.stdout.trim()) return remote.stdout;
  const base = await resolveDiffBaseRef(
    worker.worktreePath,
    await resolveDefaultBranch(worker.repoPath || worker.worktreePath),
    worker.repoPath,
  );
  const local = await git(['diff', `${base}...HEAD`], worker.worktreePath, {
    reject: false,
    timeoutMs: DIFF_TIMEOUT_MS,
  });
  if (local.exitCode !== 0) throw new Error('Could not read the PR diff.');
  return local.stdout;
}

/** The agent Review would pick, else the one that wrote the change. */
async function chooseChecker(worker: Thread, chats: Thread[]): Promise<ReviewAgentRef> {
  return (await chooseReviewAgent(worker, chats)) ?? reviewAuthor(worker, chats);
}

function captureFiles(worktreePath: string, pairs: EvidencePair[]) {
  const abs = (path: string | undefined) => (path ? join(worktreePath, path) : null);
  const captures = pairs.map((p) => ({
    label: p.label,
    before: abs(p.before?.path),
    after: abs(p.after?.path),
  }));
  const images = captures.flatMap((c) => [c.before, c.after]).filter((p): p is string => Boolean(p));
  return { captures, images };
}

/** Same record on every live chat in the checkout, so any tab's Proof shows it. */
function writeCheck(worker: Thread, record: CompletionCheck): void {
  const chats = threadsSharingWorktree(worker.worktreePath);
  const ids = new Set([worker.id, ...chats.map((t) => t.id)]);
  for (const id of ids) {
    try {
      updateThread(id, { completionCheck: record });
    } catch {
      // a chat removed mid-check
    }
  }
}

/** Checkouts with a check in flight in this process. */
const inFlight = new Set<string>();

async function runCheck(
  worker: Thread,
  start: CompletionCheck,
  deps: CompletionCheckDeps,
): Promise<CompletionCheck | null> {
  const key = worker.worktreePath;
  if (inFlight.has(key)) return null;
  inFlight.add(key);
  const nowIso = () => (deps.now?.() ?? new Date()).toISOString();
  try {
    const brief = readTaskBrief(worker.worktreePath);
    if (!brief) return null;
    const criteria = completionCriteria(brief);
    let record: CompletionCheck = { ...start, criteria: criteria.source };
    writeCheck(worker, record);
    let verdict: CompletionVerdict | null;
    try {
      const chats = threadsSharingWorktree(worker.worktreePath);
      const checker = await (deps.checker ?? chooseChecker)(worker, chats);
      record = { ...record, checker: agentKindLabel(checker.agent, checker.acpHarness) };
      if (!(COMPLETION_CHECK_AGENTS as readonly string[]).includes(checker.agent)) {
        throw new Error(`The completion check runs on Claude Code or Codex; ${record.checker} has no read-only one-shot mode.`);
      }
      const diff = await (deps.diff ?? prDiff)(worker, start.prUrl);
      const pairs = await listEvidencePairs(worker.worktreePath, EVIDENCE_PAIRS);
      const { captures, images } = captureFiles(worker.worktreePath, pairs);
      const prompt = completionCheckPrompt({ brief, criteria, diff, captures });
      const readDirs = images.length > 0 ? [join(worker.worktreePath, EVIDENCE_DIR)] : [];
      const reply = await (deps.run ?? runOneShotCheck)({ checker, prompt, images, readDirs });
      verdict = parseCompletionVerdict(reply);
      if (!verdict) throw new Error('The checker did not answer met or not met with a specific miss.');
    } catch (err) {
      record = { ...record, status: 'error', error: errorText(err), at: nowIso() };
      writeCheck(worker, record);
      return record;
    }
    const next = nextCompletionCheck(record, verdict, nowIso());
    writeCheck(worker, next.record);
    if (!next.sendBack) return next.record;
    try {
      await deps.send(worker.id, sendBackPrompt(next.sendBack, next.record.sendBacks));
      return next.record;
    } catch (err) {
      const failed: CompletionCheck = {
        ...next.record,
        status: 'error',
        error: `Could not send the misses back: ${errorText(err)}`,
        at: nowIso(),
      };
      writeCheck(worker, failed);
      return failed;
    }
  } finally {
    inFlight.delete(key);
  }
}

/**
 * A PR was connected to `from`'s checkout. Starts the check when that
 * checkout has a brief and this PR has not been checked. Best-effort.
 */
export async function runCompletionCheckOnPr(
  from: Thread,
  prUrl: string,
  deps: CompletionCheckDeps,
): Promise<CompletionCheck | null> {
  // A brief belongs to one isolated worktree; the project folder is shared.
  if (!from.worktreePath?.trim() || isGlobalThread(from) || isCowboyThread(from) || isPrimaryCheckoutThread(from)) return null;
  if (!readTaskBrief(from.worktreePath)) return null;
  const worker = completionWorker(threadsSharingWorktree(from.worktreePath), from);
  if (!worker) return null;
  const now = deps.now?.() ?? new Date();
  const prev = worker.completionCheck;
  if (!shouldStartCompletionCheck(prev, prUrl, now.getTime())) return null;
  const at = now.toISOString();
  // A check a quit cut off resumes with its send-backs; a new PR starts over.
  const start: CompletionCheck =
    prev && samePrIdentity(prev.prUrl, prUrl)
      ? { ...prev, workerThreadId: worker.id, status: 'checking', at }
      : {
          prUrl,
          workerThreadId: worker.id,
          status: 'checking',
          misses: [],
          attempts: 0,
          sendBacks: 0,
          sendBackLimit: COMPLETION_SEND_BACK_LIMIT,
          at,
        };
  return runCheck(worker, start, deps);
}

/** A turn finished on `threadId`: re-check when it answered a send-back. Best-effort. */
export async function runCompletionRecheck(
  threadId: string,
  deps: CompletionCheckDeps,
): Promise<CompletionCheck | null> {
  const thread = readThread(threadId);
  if (!thread || thread.status === 'archived' || !shouldRecheckAfterTurn(thread)) return null;
  const now = (deps.now?.() ?? new Date()).toISOString();
  return runCheck(thread, { ...thread.completionCheck!, status: 'checking', at: now }, deps);
}

type QueueSend = CompletionCheckDeps['send'];

/** Orchestrator hook: a PR connected to this chat's checkout. Never throws or blocks. */
export function completionCheckOnPr(threadId: string, prUrl: string, send: QueueSend): void {
  const from = readThread(threadId);
  if (from) void runCompletionCheckOnPr(from, prUrl, { send }).catch(() => undefined);
}

/** Orchestrator hook: a turn finished cleanly on this chat. Never throws or blocks. */
export function completionCheckAfterTurn(threadId: string, send: QueueSend): void {
  void runCompletionRecheck(threadId, { send }).catch(() => undefined);
}
