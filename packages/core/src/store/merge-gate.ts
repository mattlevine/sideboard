/**
 * The merge gate: the autonomy dial's `merge` kind (Settings → Projects →
 * Merges). A worktree agent calls the `merge_gate` tool right before it
 * merges, and merges only when the gate says `merge`.
 *
 * - allow: merge. never: refuse, even when the person asked.
 * - ask (default): merge when the person asked for it (a grant below), or
 *   when they tapped Merge on this exact head in Needs you. Otherwise the
 *   gate writes a draft to `~/.sideboard/merge-drafts.json` and returns the
 *   ask_user payload for a Merge / Don't merge row.
 *
 * A person's request is a grant in `~/.sideboard/merge-grants.json`, written
 * only from the person's own sends: the desktop composer, Needs you, and the
 * Merge button (`apps/desktop/src/main/person-send-ipc.ts`), and the phone
 * (`runPhonePrompt` in `remote/listen.ts`). Never from `Orchestrator.send`,
 * so an orchestrator's `ask_git merge` or `send_to_chat` grants nothing. A
 * grant lasts `MERGE_GRANT_MS` and covers:
 * - the chat it was typed in (its own PR, or the PRs it names);
 * - chats under it (an orchestrator's workers): the PRs it names, or with no
 *   number, each worker's PR that is ready (not a draft, no failing check);
 * - any chat in the same project, for a PR it names by number.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { canonicalizeRepoPath, getPrCiChecks, getPrDetails } from '../git/worktree.js';
import { PLAN_QUESTION_ANSWERS_PREFIX } from '../plan/ask-user.js';
import type { PrCheckRun } from '../types/thread.js';
import {
  OUTBOUND_DRAFT_ASKS,
  outboundDraftAnswer,
  type MergeChecks,
  type MergeDraftFacts,
  type OutboundPolicy,
  type PostDraftAskQuestion,
} from './outbound-autonomy.js';
import { outboundDraftsPath, readOutboundDrafts, writeOutboundDrafts, type MergeDraft } from './outbound-drafts.js';

/** How long "merge" from the person stays an answer: long enough to wait out CI, short enough to mean this request. */
export const MERGE_GRANT_MS = 60 * 60 * 1000;

export interface MergeGrant {
  /** The chat the person typed in, or whose Merge button they clicked. */
  chatId: string;
  /** That chat's project, so a PR named from another chat in the project counts. */
  repoPath: string | null;
  /** PR numbers the person named. Empty: that chat's PR, or its workers' ready PRs. */
  prs: number[];
  at: string;
  expiresAt: string;
}

// ── What the person said ───────────────────────────────────────────────────

/** A word just before "merge" that turns it down: "don't merge", "no need to merge". */
const NEGATION = /\b(?:don[’']?t|do not|never|not|no|without|won[’']?t|shouldn[’']?t|can[’']?t|stop|hold off(?: on)?)\b/i;
/** "merge" as a branch operation, not a pull request: "merge main into", "merge conflicts". */
const BRANCH_MERGE = /^merge\s+(?:in\s+)?(?:the\s+)?(?:latest\s+)?(?:remote branch|conflicts?\b|(?:origin\/|upstream\/)?(?:main|master|develop|trunk)\b|from\b|upstream\b)/i;
/** A question about what happened, not a request: "did you merge it?". */
const PAST_QUESTION = /^(?:did|was|were|has|have|had|is|are|why|what|when|who|how|where)\b[^?]*\?$/i;

/**
 * Whether the person's message asks to merge, and which PRs it names. Null
 * when it does not ask. "merge", "merge 547 and 548", "ok merge #12",
 * "Merge PR." all ask; "don't merge yet", "merge main into this branch",
 * and "did you merge?" do not. A number in a clause that asks to merge is a
 * PR it names: a stray number only narrows the request, so the gate asks.
 */
export function personMergeRequest(message: string): { prs: number[] } | null {
  const prs = new Set<number>();
  let asked = false;
  for (const m of message.matchAll(/\/pull\/(\d+)/g)) prs.add(Number(m[1]));
  for (const sentence of message.match(/[^.!?;\n]+[.!?;]?/g) ?? []) {
    const clause = sentence.trim();
    if (PAST_QUESTION.test(clause)) continue;
    for (const hit of clause.matchAll(/\bmerge\b/gi)) {
      const at = hit.index ?? 0;
      const before = clause.slice(0, at).split(/\s+/).filter(Boolean).slice(-3).join(' ');
      const after = clause.slice(at);
      if (NEGATION.test(before) || BRANCH_MERGE.test(after) || /^merge[- ]conflict/i.test(after)) continue;
      asked = true;
      for (const n of after.matchAll(/#?\b(\d{1,6})\b/g)) prs.add(Number(n[1]));
    }
  }
  if (!asked) return null;
  return { prs: [...prs].filter((n) => n > 0).sort((a, b) => a - b) };
}

/** The labels the person picked (and any Other text) in a formatted ask_user answer. */
function pickedAnswers(message: string): string {
  return [...message.matchAll(/^\s*→\s*(.+?)\s*$/gm)].map((m) => m[1]).join('\n');
}

// ── Grants ─────────────────────────────────────────────────────────────────

export function mergeGrantsPath(home = homedir()): string {
  return join(home, '.sideboard', 'merge-grants.json');
}

export function readMergeGrants(path = mergeGrantsPath()): MergeGrant[] {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { grants?: unknown };
    return Array.isArray(parsed.grants) ? (parsed.grants as MergeGrant[]) : [];
  } catch {
    return [];
  }
}

function writeMergeGrants(grants: MergeGrant[], path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ grants }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

type PersonChat = {
  id: string;
  repoPath?: string | null;
  agentBlock?: { questions?: readonly PostDraftAskQuestion[] } | null;
};

/**
 * Record a merge the person asked for in `chat`. Call only from the person's
 * own send paths, before the message goes to the agent. An answer to a draft
 * ask (Merge / Don't merge, Post, Upload) is recorded on the draft instead, and
 * in any other ask answer only the picked labels count, not the question text.
 */
export function recordPersonMergeRequest(
  chat: PersonChat | null | undefined,
  message: string,
  opts: { home?: string; now?: Date } = {},
): MergeGrant | null {
  if (!chat?.id || typeof message !== 'string') return null;
  if (outboundDraftAnswer(chat.agentBlock?.questions, message)) return null;
  const said = message.trim().startsWith(PLAN_QUESTION_ANSWERS_PREFIX) ? pickedAnswers(message) : message;
  const request = personMergeRequest(said);
  if (!request) return null;
  const now = opts.now ?? new Date();
  const grant: MergeGrant = {
    chatId: chat.id,
    repoPath: chat.repoPath?.trim() || null,
    prs: request.prs,
    at: now.toISOString(),
    expiresAt: new Date(now.getTime() + MERGE_GRANT_MS).toISOString(),
  };
  const path = mergeGrantsPath(opts.home);
  const live = readMergeGrants(path).filter((g) => Date.parse(g.expiresAt) > now.getTime());
  writeMergeGrants([...live, grant], path);
  return grant;
}

/** Record from a person's send. A broken grants file must not block the message. */
export function recordPersonMergeRequestQuietly(chat: PersonChat | null | undefined, message: string): void {
  try {
    recordPersonMergeRequest(chat, message);
  } catch (err) {
    console.warn('[sideboard] could not record the merge request', err);
  }
}

// ── The gate ───────────────────────────────────────────────────────────────

/** The chat asking to merge: its id, project, and the chats above it (orchestrators), nearest first. */
export type MergeGateChat = { id: string; repoPath: string | null; ancestors: string[] };

/** The pull request about to merge, as the forge reports it now. */
export type MergePr = MergeDraftFacts & { number: number; repo: string; headSha: string; isDraft: boolean };

export type MergeAskUser = {
  questions: Array<{
    header: string;
    question: string;
    multiSelect: false;
    options: Array<{ label: string; description: string }>;
  }>;
};

export type MergeGateResult =
  | { action: 'merge'; reason: string }
  | { action: 'refuse'; reason: string }
  | { action: 'ask'; reason: string; draft: string; askUser: MergeAskUser };

const samePath = (a: string | null | undefined, b: string | null | undefined): boolean =>
  Boolean(a?.trim() && b?.trim() && canonicalizeRepoPath(a.trim()) === canonicalizeRepoPath(b.trim()));

/** Ready for a bare "merge" from an orchestrator chat: not a draft, and no check failing. */
function isReady(pr: MergePr): boolean {
  return !pr.isDraft && !(pr.checks?.failed ?? 0);
}

/** The live grant that covers this merge, if any (see the module comment for the rule). */
export function findMergeGrant(
  grants: readonly MergeGrant[],
  chat: MergeGateChat,
  pr: MergePr,
  now: Date,
): MergeGrant | null {
  for (const grant of grants) {
    if (!(Date.parse(grant.expiresAt) > now.getTime())) continue;
    const named = grant.prs.length > 0;
    if (named && !grant.prs.includes(pr.number)) continue;
    if (grant.chatId === chat.id) return grant;
    if (chat.ancestors.includes(grant.chatId) && (named || isReady(pr))) return grant;
    if (named && samePath(grant.repoPath, chat.repoPath)) return grant;
  }
  return null;
}

/** Same id for the same repo, PR, and head. A new push is a new draft, so the person sees what merges. */
export function mergeDraftId(repo: string, pr: number, headSha: string): string {
  return createHash('sha256').update(`${repo}\n${pr}\n${headSha}`).digest('hex').slice(0, 16);
}

/** The ask's question, and the draft's match key. */
export function mergeAskQuestion(pr: Pick<MergePr, 'number' | 'title' | 'base'>): string {
  const title = pr.title.trim() ? ` “${pr.title.trim()}”` : '';
  const base = pr.base.trim() ? ` into ${pr.base.trim()}` : '';
  return `Merge PR #${pr.number}${title}${base}?`;
}

export function mergeAskPayload(pr: MergePr): MergeAskUser {
  const ask = OUTBOUND_DRAFT_ASKS.merge;
  const base = pr.base.trim() || 'its base branch';
  return {
    questions: [
      {
        header: ask.header,
        question: mergeAskQuestion(pr),
        multiSelect: false,
        options: [
          { label: ask.approve, description: `Merges PR #${pr.number} into ${base} on ${pr.repo || 'the forge'}.` },
          { label: ask.decline, description: `PR #${pr.number} stays open. Nothing merges.` },
        ],
      },
    ],
  };
}

/**
 * Decide one merge, and under ask write the pending draft the Needs you row
 * reads. Pure apart from the grants and drafts files under `home`.
 */
export function mergeGate(input: {
  policy: OutboundPolicy;
  chat: MergeGateChat;
  pr: MergePr;
  worktreePath: string;
  home?: string;
  now?: Date;
}): MergeGateResult {
  const { policy, chat, pr } = input;
  if (policy === 'allow') return { action: 'merge', reason: 'Merges are set to Allow for this project.' };
  if (policy === 'never') {
    return {
      action: 'refuse',
      reason: 'Merges are set to Never for this project. Do not merge. Tell the person the PR is ready to merge on the forge.',
    };
  }
  const now = input.now ?? new Date();
  const grant = findMergeGrant(readMergeGrants(mergeGrantsPath(input.home)), chat, pr, now);
  if (grant) {
    const where = grant.chatId === chat.id ? 'in this chat' : 'in the chat that owns this one';
    return { action: 'merge', reason: `The person asked to merge ${where}.` };
  }
  const path = outboundDraftsPath('merge', input.home);
  const file = readOutboundDrafts('merge', path);
  const id = mergeDraftId(pr.repo, pr.number, pr.headSha);
  const existing = file.drafts[id];
  if (existing?.status === 'approved') return { action: 'merge', reason: 'The person tapped Merge on this head.' };
  if (existing?.status === 'declined') {
    return { action: 'refuse', reason: "The person tapped Don't merge. Do not merge unless they ask again." };
  }
  const draft: MergeDraft = {
    id,
    pr: pr.number,
    repo: pr.repo,
    worktreePath: input.worktreePath,
    status: 'pending',
    createdAt: existing?.createdAt ?? now.toISOString(),
    question: mergeAskQuestion(pr),
    headSha: pr.headSha,
    title: pr.title,
    base: pr.base,
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: pr.changedFiles,
    checks: pr.checks,
  };
  file.drafts[id] = draft;
  writeOutboundDrafts(file, path);
  return {
    action: 'ask',
    reason: 'Merges are set to Ask first, and the person has not asked for this merge.',
    draft: id,
    askUser: mergeAskPayload(pr),
  };
}

// ── The forge's view of the PR ─────────────────────────────────────────────

/** `owner/name` from a pull request URL, or ''. */
export function repoFromPrUrl(url: string | null | undefined): string {
  const m = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pulls?\/\d+/.exec(String(url ?? '').trim());
  return m ? m[1]! : '';
}

/** Count CI rows by outcome. Skipped and cancelled rows are neither. Null when there are none. */
export function summarizeChecks(rows: readonly PrCheckRun[] | null | undefined): MergeChecks | null {
  if (!rows?.length) return null;
  const out = { passed: 0, failed: 0, pending: 0 };
  for (const row of rows) {
    if (row.bucket === 'pass') out.passed += 1;
    else if (row.bucket === 'fail') out.failed += 1;
    else if (row.bucket === 'pending') out.pending += 1;
  }
  return out;
}

/** The PR as the forge reports it now (title, head, diff stat, checks). Null when it cannot be read. */
export async function fetchMergePr(cwd: string, selector: string): Promise<MergePr | null> {
  const details = await getPrDetails(cwd, selector);
  if (!details || !Number.isFinite(details.number)) return null;
  const checks = await getPrCiChecks(cwd, selector).catch(() => null);
  return {
    number: details.number,
    repo: repoFromPrUrl(details.url),
    headSha: details.commits.at(-1)?.oid ?? '',
    title: details.title,
    base: details.baseRefName,
    isDraft: details.isDraft,
    additions: details.additions,
    deletions: details.deletions,
    changedFiles: details.changedFiles,
    checks: summarizeChecks(checks),
  };
}
