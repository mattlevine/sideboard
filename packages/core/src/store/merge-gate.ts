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
 * grant lasts `MERGE_GRANT_MS` (a named PR merges once, so a grant that names
 * PRs is spent when they merge) and covers:
 * - the chat it was typed in (a bare "merge": that chat's own PR; or the PRs it names);
 * - chats under it (an orchestrator's workers, checkouts it took over from an
 *   archived orchestrator, and its quota continuations count as the same
 *   orchestrator): with no number, each worker's PR with no failing check that
 *   is either out of draft or a draft whose CI is all green;
 * - any chat in the same project, for a PR it names by number. A Global
 *   orchestrator has no project, so its numbers cover the workers under it.
 *
 * A Don't merge the person tapped on a PR after the grant still refuses it.
 *
 * An embedded MCP App's messages use their own IPC and grant nothing.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { canonicalizeRepoPath } from '../git/worktree.js';
import { isPlanQuestionAnswersMessage, pickedAnswerLines } from '../plan/ask-user.js';
import { mergeBaseTip, mergePatchId } from './merge-patch.js';
import { GLOBAL_WORKSPACE_ID } from './orchestrator-thread.js';
import {
  OUTBOUND_DRAFT_ASKS,
  outboundDraftAnswer,
  type OutboundPolicy,
  type PostDraftAskQuestion,
} from './outbound-autonomy.js';
import {
  outboundDraftsPath,
  readOutboundDrafts,
  writeOutboundDrafts,
  writePrivateJson,
  type MergeDraft,
} from './outbound-drafts.js';
import type { MergePr } from './merge-pr.js';

export { fetchMergePr, type MergePr } from './merge-pr.js';

/** How long "merge" from the person stays an answer: long enough for review, fixes, and CI; short enough to mean today's request. */
export const MERGE_GRANT_MS = 24 * 60 * 60 * 1000;

export interface MergeGrant {
  /** The chat the person typed in, or whose Merge button they clicked. */
  chatId: string;
  /** That chat's project, so a PR named from another chat in the project counts. */
  repoPath: string | null;
  /** PR numbers the person named. Empty: that chat's PR, or its workers' ready PRs. */
  prs: number[];
  /** When the person asked. Older grants lack it: `expiresAt` minus the grant length then. */
  grantedAt?: string;
  expiresAt: string;
}

// ── What the person said ───────────────────────────────────────────────────

/** Words that may come before the verb in an instruction: "ok merge", "go ahead and merge", "you can just merge". */
const LEAD = /^(?:(?:ok(?:ay)?|yes|please|then|just|go ahead and|can you|you can)[\s,]+)*/i;
/** A list of PR numbers: "547", "#12", "547, 548", "547 and 548". */
const NUMBER_LIST = String.raw`#?\d{1,6}(?:\s*(?:,|and|&)\s*#?\d{1,6})*`;
/** What may follow the verb: a pull request, a number list, a PR link, or a pronoun. */
const OBJECT = String.raw`(?:it|them(?:\s+all)?|both|all(?:\s+of\s+them)?|the\s+(?:others|rest|remaining\s+(?:ones|prs))|this(?:\s+one)?|that(?:\s+one)?|(?:the\s+|this\s+|that\s+|my\s+)?(?:prs?|pull\s+requests?)(?:\s+${NUMBER_LIST})?(?:\s+into\s+\S+)?|${NUMBER_LIST}|https?:\/\/\S+\/pulls?\/\d+\S*)`;
/** What may close the instruction: "now", "please", or a condition ("when green", "after 3 reviews"). */
const TAIL = String.raw`(?:\s+(?:now|please|too|for me|(?:when|once|after|if|as soon as|and|then)\b.*))?`;
const INSTRUCTION = new RegExp(String.raw`^merge(?:\s+${OBJECT})?${TAIL}\s*[.!?;]?$`, 'i');

/**
 * Clauses: sentences, lines, and comma clauses that start with a word ("yes,
 * merge 547"; not "547, 548"). A later comma item splits at "and merge"
 * ("cancel 571, keep 566 in draft and merge the others"); a sentence with no
 * comma does not ("review and merge <link>" is one clause).
 */
function clauses(message: string): string[] {
  const out: string[] = [];
  for (const sentence of message.split(/(?<=[.!?;])\s+|\n+/)) {
    const items = sentence.split(/,\s*(?=[a-z])/i);
    items.forEach((item, i) => out.push(...(i > 0 ? item.split(/\s+and\s+(?=merge\b)/i) : [item])));
  }
  return out.map((c) => c.trim()).filter(Boolean);
}

/** The PRs an instruction names: `#n`, `PR n`, `/pull/n`, or the number list right after the verb. */
function namedPrs(instruction: string): number[] {
  const out: number[] = [];
  const list = new RegExp(String.raw`^merge\s+(?:(?:the\s+)?(?:prs?|pull\s+requests?)\s+)?(${NUMBER_LIST})`, 'i').exec(instruction);
  if (list) for (const n of list[1]!.matchAll(/\d+/g)) out.push(Number(n[0]));
  for (const m of instruction.matchAll(/#(\d{1,6})\b|\bprs?\s*#?(\d{1,6})\b|\/pulls?\/(\d+)/gi)) {
    out.push(Number(m[1] ?? m[2] ?? m[3]));
  }
  return out;
}

/**
 * Whether the person's message asks to merge, and which PRs it names. Null
 * when it does not ask. "merge" counts only as an instruction: at the start of
 * a clause, after at most ok / yes / please / then / just / go ahead and /
 * can you / you can, followed by nothing, a pull request, PR numbers, a link, a
 * pronoun, or a condition. So "merge", "merge 547", "ok merge it",
 * "yes, merge 547 and 548", "merge #12", and "go ahead and merge" ask; "don't
 * merge", "hold the merge", "merge main into this branch", "merge sort is
 * slow", and "did you merge?" do not.
 */
export function personMergeRequest(message: string): { prs: number[] } | null {
  if (!/merge/i.test(message)) return null;
  const prs = new Set<number>();
  let asked = false;
  for (const clause of clauses(message)) {
    const instruction = clause.replace(LEAD, '');
    if (!INSTRUCTION.test(instruction)) continue;
    asked = true;
    for (const n of namedPrs(instruction)) prs.add(n);
  }
  if (!asked) return null;
  return { prs: [...prs].filter((n) => n > 0).sort((a, b) => a - b) };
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

/** The chat a person sent from: enough to record a draft answer or a merge request. */
export type PersonChat = {
  id: string;
  repoPath?: string | null;
  worktreePath?: string | null;
  agentBlock?: { questions?: readonly PostDraftAskQuestion[] } | null;
};

/**
 * Write a grant for a merge the person asked for in `chat`: the PRs they named,
 * or none for that chat's PR (and its workers' ready PRs). The Merge button
 * calls this directly; typed messages go through `recordPersonMergeRequest`.
 */
export function grantPersonMerge(
  chat: Pick<PersonChat, 'id' | 'repoPath'>,
  prs: number[],
  opts: { home?: string; now?: Date } = {},
): MergeGrant {
  const now = opts.now ?? new Date();
  const grant: MergeGrant = {
    chatId: chat.id,
    repoPath: chat.repoPath?.trim() || null,
    prs,
    grantedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + MERGE_GRANT_MS).toISOString(),
  };
  const path = mergeGrantsPath(opts.home);
  const live = readMergeGrants(path).filter((g) => Date.parse(g.expiresAt) > now.getTime());
  writePrivateJson(path, { grants: [...live, grant] });
  return grant;
}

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
  const said = isPlanQuestionAnswersMessage(message.trim()) ? pickedAnswerLines(message).join('\n') : message;
  const request = personMergeRequest(said);
  return request ? grantPersonMerge(chat, request.prs, opts) : null;
}

// ── The gate ───────────────────────────────────────────────────────────────

/** The chat asking to merge: its id, project, and the chats above it (orchestrators), nearest first. */
export type MergeGateChat = {
  id: string;
  repoPath: string | null;
  ancestors: string[];
  /** This chat's own linked PR, when known. A bare "merge" typed here covers only that one. */
  ownPr: number | null;
};


type MergeAskUser = {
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

/**
 * Whether a bare "merge" from an orchestrator chat covers a worker's PR now:
 * `ready` when no check fails and the PR is out of draft or a draft whose CI is
 * all green; `failing` or `pending` (a draft whose CI has not finished) refuse
 * until CI is green; `no` (a draft with no CI) asks the person.
 */
function workerPrReadiness(pr: MergePr): 'ready' | 'failing' | 'pending' | 'no' {
  const checks = pr.checks;
  if (checks?.failed) return 'failing';
  if (!pr.isDraft) return 'ready';
  if (!checks) return 'no';
  if (checks.pending) return 'pending';
  return checks.passed > 0 ? 'ready' : 'no';
}

const time = (iso: string | undefined): number => Date.parse(iso ?? '') || 0;

/** Grants saved before `grantedAt` lasted an hour. */
const LEGACY_GRANT_MS = 60 * 60 * 1000;

/** When the person made this grant. */
function grantedAt(grant: MergeGrant): number {
  return time(grant.grantedAt) || time(grant.expiresAt) - LEGACY_GRANT_MS;
}

type GrantMatch = { grant: MergeGrant; wait?: 'failing' | 'pending' };

/**
 * The live grant that covers this merge, if any (see the module comment for
 * the rule). `wait` marks a worker's PR a bare "merge" would cover once CI is
 * green. A grant older than the person's last Don't merge on this PR is
 * skipped (`declinedAt`).
 */
function findMergeGrant(
  grants: readonly MergeGrant[],
  chat: MergeGateChat,
  pr: MergePr,
  now: Date,
  declinedAt: number,
): GrantMatch | null {
  let waiting: GrantMatch | null = null;
  for (const grant of grants) {
    if (!(Date.parse(grant.expiresAt) > now.getTime())) continue;
    if (grantedAt(grant) < declinedAt) continue;
    const named = grant.prs.length > 0;
    if (named && !grant.prs.includes(pr.number)) continue;
    if (grant.chatId === chat.id) {
      if (named || chat.ownPr === pr.number) return { grant };
      continue;
    }
    // A named PR must be in this chat's project. A Global orchestrator spans
    // projects, so its numbers cover only the workers under it.
    const sameRepo = samePath(grant.repoPath, chat.repoPath);
    const above = chat.ancestors.includes(grant.chatId);
    if (named && (sameRepo || (above && grant.repoPath === GLOBAL_WORKSPACE_ID))) return { grant };
    // A worker's own PR only: not another PR it passes to merge_gate.
    if (named || !above || chat.ownPr !== pr.number) continue;
    const readiness = workerPrReadiness(pr);
    if (readiness === 'ready') return { grant };
    if (readiness !== 'no') waiting ??= { grant, wait: readiness };
  }
  return waiting;
}

/**
 * A merge draft as the gate stores it. `headSha` is the head the ask was for.
 * On a draft approved by carrying an earlier Merge forward, `carriedFrom` is
 * the approved head it came from, `patchId` the patch both heads share, and
 * `carriedAt` when the gate carried it; `answeredAt` stays the person's answer.
 */
type StoredMergeDraft = MergeDraft & { headSha?: string; carriedFrom?: string; patchId?: string; carriedAt?: string };
type HeadDraft = StoredMergeDraft & { headSha: string };

/** How many earlier Merge answers on one PR the gate compares with a new head. */
const MAX_CARRY_CANDIDATES = 4;

/** When the person last tapped Don't merge on any head of this PR, or -1. */
function lastDeclineAt(drafts: Record<string, StoredMergeDraft>, pr: MergePr): number {
  let at = -1;
  for (const d of Object.values(drafts)) {
    if (d.status === 'declined' && d.repo === pr.repo && d.pr === pr.number) at = Math.max(at, time(d.answeredAt));
  }
  return at;
}

/**
 * The person's standing answer for this head, if any: Merge (a carried one only
 * while no Don't merge on this PR is newer than the carry), or Don't merge.
 */
function answerForHead(drafts: Record<string, StoredMergeDraft>, pr: MergePr, id: string): MergeGateResult | null {
  const here = drafts[id];
  if (here?.status === 'declined') {
    return { action: 'refuse', reason: "The person tapped Don't merge. Do not merge unless they ask again." };
  }
  if (here?.status !== 'approved') return null;
  if (!here.carriedFrom) return { action: 'merge', reason: 'The person tapped Merge on this head.' };
  if (lastDeclineAt(drafts, pr) > time(here.carriedAt)) return null;
  return { action: 'merge', reason: `The person tapped Merge on ${here.carriedFrom.slice(0, 7)}. This head has the same patch (a clean rebase).` };
}

/** Approved drafts on other heads of this PR and base, newer than any Don't merge on it, newest first. */
function carryCandidates(drafts: Record<string, StoredMergeDraft>, pr: MergePr): HeadDraft[] {
  const declined = lastDeclineAt(drafts, pr);
  return Object.values(drafts)
    .filter(
      (d): d is HeadDraft =>
        d.status === 'approved' &&
        d.repo === pr.repo &&
        d.pr === pr.number &&
        d.base === pr.base &&
        Boolean(d.headSha) &&
        d.headSha !== pr.headSha &&
        time(d.answeredAt) > declined,
    )
    .sort((a, b) => time(b.answeredAt) - time(a.answeredAt) || time(b.carriedAt) - time(a.carriedAt))
    .slice(0, MAX_CARRY_CANDIDATES);
}

/**
 * Carry a Merge answer to a head that only moved by a clean rebase: a
 * candidate (`carryCandidates`) whose head's patch (`mergePatchId`, against
 * the forge's base tip) equals this head's. Any change to the content, an old
 * head or a base tip that can no longer be read asks again. Returns the
 * approved draft it carries from, or null.
 */
function carriedMergeApproval(
  drafts: Record<string, StoredMergeDraft>,
  pr: MergePr,
  worktreePath: string,
): { from: HeadDraft; patchId: string } | null {
  const candidates = carryCandidates(drafts, pr);
  if (!candidates.length) return null;
  const tip = mergeBaseTip(worktreePath, pr.base);
  const head = mergePatchId(worktreePath, tip, pr.headSha);
  if (!head) return null;
  const from = candidates.find((d) => mergePatchId(worktreePath, tip, d.headSha) === head);
  return from ? { from, patchId: head } : null;
}

/** Same id for the same repo, PR, and head. A new push is a new draft, so the person sees what merges. */
function mergeDraftId(repo: string, pr: number, headSha: string): string {
  return createHash('sha256').update(`${repo}\n${pr}\n${headSha}`).digest('hex').slice(0, 16);
}

/** The ask's question, and the draft's match key. */
function mergeAskQuestion(pr: Pick<MergePr, 'number' | 'title' | 'base'>): string {
  const title = pr.title.trim() ? ` “${pr.title.trim()}”` : '';
  const base = pr.base.trim() ? ` into ${pr.base.trim()}` : '';
  return `Merge PR #${pr.number}${title}${base}?`;
}

function mergeAskPayload(pr: MergePr): MergeAskUser {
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
 * reads. Reads the grants and drafts files under `home`, and, when the head
 * moved since a Merge answer on this PR, git in `worktreePath`.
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
  const path = outboundDraftsPath('merge', input.home);
  const id = mergeDraftId(pr.repo, pr.number, pr.headSha);
  const before = readOutboundDrafts('merge', path).drafts as Record<string, StoredMergeDraft>;
  const match = findMergeGrant(readMergeGrants(mergeGrantsPath(input.home)), chat, pr, now, lastDeclineAt(before, pr));
  if (match) return grantResult(match, chat, pr);
  const answered = answerForHead(before, pr, id);
  if (answered) return answered;
  // The head moved since a Merge answer: carry it only when the patch is the same (a clean rebase).
  const carried = carriedMergeApproval(before, pr, input.worktreePath);
  // The git work above can take seconds. Re-read, so an answer recorded meanwhile wins
  // (answers have no lock; this compares and writes right away).
  const file = readOutboundDrafts('merge', path);
  const drafts = file.drafts as Record<string, StoredMergeDraft>;
  const answeredMeanwhile = answerForHead(drafts, pr, id);
  if (answeredMeanwhile) return answeredMeanwhile;
  const carry = carried && carryCandidates(drafts, pr).some((d) => d.id === carried.from.id) ? carried : null;
  const existing = drafts[id];
  const { number, isDraft: _isDraft, ...facts } = pr;
  const draft: StoredMergeDraft = {
    ...facts,
    id,
    pr: number,
    worktreePath: input.worktreePath,
    status: 'pending',
    createdAt: existing?.createdAt ?? now.toISOString(),
    question: mergeAskQuestion(pr),
  };
  const next: StoredMergeDraft = carry
    ? {
        ...draft,
        status: 'approved',
        answeredAt: carry.from.answeredAt,
        carriedFrom: carry.from.headSha,
        patchId: carry.patchId,
        carriedAt: now.toISOString(),
      }
    : draft;
  // A retry on the same head with the same facts leaves the file alone.
  if (JSON.stringify(existing) !== JSON.stringify(next)) {
    drafts[id] = next;
    writeOutboundDrafts(file, path);
  }
  if (carry) {
    return {
      action: 'merge',
      reason: `The person tapped Merge on ${carry.from.headSha.slice(0, 7)}. This head has the same patch (a clean rebase).`,
    };
  }
  return {
    action: 'ask',
    reason: 'Merges are set to Ask first, and the person has not asked for this merge.',
    draft: id,
    askUser: mergeAskPayload(pr),
  };
}

/** What the gate says when a person's grant covers this merge, or will once CI is green. */
function grantResult(match: GrantMatch, chat: MergeGateChat, pr: MergePr): MergeGateResult {
  const where = match.grant.chatId === chat.id ? 'in this chat' : 'in the chat that owns this one';
  if (match.wait === 'failing') {
    return {
      action: 'refuse',
      reason: `The person asked to merge ${where}, but PR #${pr.number} has failing checks. Fix them and push, then call merge_gate again once CI is green.`,
    };
  }
  if (match.wait === 'pending') {
    return {
      action: 'refuse',
      reason: `The person asked to merge ${where}, but PR #${pr.number} is a draft and its CI has not finished (or a check was cancelled: re-run it). Wait for CI, then call merge_gate again.`,
    };
  }
  const draft = pr.isDraft ? ' It is a draft: mark it ready for review first (for example `gh pr ready`).' : '';
  const pin = pr.headSha ? ` Merge head ${pr.headSha} only (on GitHub: \`gh pr merge --match-head-commit ${pr.headSha}\`).` : '';
  return { action: 'merge', reason: `The person asked to merge ${where}.${draft}${pin}` };
}
