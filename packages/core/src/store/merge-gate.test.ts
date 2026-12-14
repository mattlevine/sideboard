import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatPlanQuestionAnswers } from '../plan/ask-user.js';
import {
  mergeGate,
  mergeGrantsPath,
  personMergeRequest,
  readMergeGrants,
  recordPersonMergeRequest,
  type MergeGateChat,
  type PersonChat,
  type MergePr,
} from './merge-gate.js';
import { outboundDraftAskKind } from './outbound-autonomy.js';
import {
  outboundDraftsPath,
  outboundDraftView,
  readOutboundDrafts,
  recordOutboundDraftAnswer,
  type MergeDraft,
} from './outbound-drafts.js';

/** Runs inside `mergePatchId` before it reads git: lets a test record an answer mid-comparison. */
const patchHook = vi.hoisted(() => ({ current: null as null | (() => void) }));
vi.mock('./merge-patch.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./merge-patch.js')>();
  return {
    ...real,
    mergePatchId: (...args: Parameters<typeof real.mergePatchId>) => {
      patchHook.current?.();
      return real.mergePatchId(...args);
    },
  };
});

describe('personMergeRequest', () => {
  it.each([
    ['merge', []],
    ['merge 547', [547]],
    ['ok merge it', []],
    ['yes, merge 547 and 548', [547, 548]],
    ['merge #12', [12]],
    ['go ahead and merge', []],
    ['Merge PR.', []],
    ['Merge PR into dev.', []],
    ['ok, merge 547', [547]],
    ['merge 547, 548', [547, 548]],
    ['merge #547 and #548 please', [547, 548]],
    ['Looks good. Merge it.', []],
    ['merge https://github.com/o/r/pull/12', [12]],
    ['can you merge 9?', [9]],
    ['you can merge PR 12 when CI is green', [12]],
    ['merge after 3 reviews', []],
    ['You can just merge them, don\'t post to x', []],
    ['just merge it', []],
    ['merge the others', []],
    ['cancel 571, keep 566 in draft and merge the others', []],
    ['ok, merge the rest', []],
    ['merge them all', []],
  ])('%s asks to merge', (text, prs) => {
    expect(personMergeRequest(text)).toEqual({ prs });
  });

  it.each([
    "don't merge yet",
    'Do not merge until CI is green',
    'no need to merge',
    'Merge the remote branch (main) into your branch and resolve conflicts. Then, commit and push your changes.',
    'merge main into this branch',
    'fix the merge conflicts',
    'did you merge it?',
    'Why was 547 merged?',
    'the merge_gate tool',
    'Commit and push.',
    'Hold the merge for now',
    'skip the merge',
    'fix the merge gate tests',
    'merge the two helpers into one file',
    'merge sort is slow',
    'Review the merge step in PR 12',
    'review and merge https://github.com/o/r/pull/12',
    'Is this merge-ready?',
    'merge the others into one file',
    'keep the others and merge sort them',
    'fix the tests and merge the others into main',
    'wait on the merge until Monday',
  ])('%s does not', (text) => {
    expect(personMergeRequest(text)).toBeNull();
  });
});

const PR: MergePr = {
  number: 7,
  repo: 'o/r',
  headSha: 'aaa',
  title: 'feat: merges ask first',
  base: 'main',
  isDraft: false,
  additions: 120,
  deletions: 30,
  changedFiles: 8,
  checks: { passed: 12, failed: 0, pending: 0 },
};

describe('mergeGate', () => {
  let home: string;
  const now = new Date('2026-12-11T12:00:00Z');
  const worker: MergeGateChat = { id: 'worker', repoPath: '/repo/app', ancestors: ['orch'], ownPr: 7 };
  const wt = () => join(home, 'wt');
  const gate = (over: Partial<Parameters<typeof mergeGate>[0]> = {}) =>
    mergeGate({ policy: 'ask', chat: worker, pr: PR, worktreePath: wt(), home, now, ...over });
  const person = (chat: PersonChat, text: string, at = now) =>
    recordPersonMergeRequest(chat, text, { home, now: at });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'sideboard-merge-gate-'));
    mkdirSync(wt(), { recursive: true });
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('allow merges and never refuses, even when the person asked', () => {
    person({ id: 'worker' }, 'merge');
    expect(gate({ policy: 'allow' }).action).toBe('merge');
    expect(gate({ policy: 'never' }).action).toBe('refuse');
    expect(readOutboundDrafts('merge', outboundDraftsPath('merge', home)).drafts).toEqual({});
  });

  it('an agent-started merge asks: a Merge PR row with the PR, title, diff stat, and checks', () => {
    const result = gate();
    expect(result.action).toBe('ask');
    if (result.action !== 'ask') return;
    expect(outboundDraftAskKind(result.askUser.questions)).toBe('merge');
    const question = result.askUser.questions[0]!.question;
    expect(question).toBe('Merge PR #7 “feat: merges ask first” into main?');
    expect(outboundDraftView('merge', question, wt(), outboundDraftsPath('merge', home))).toEqual({
      pr: 7,
      repo: 'o/r',
      images: [],
      merge: {
        title: 'feat: merges ask first',
        base: 'main',
        additions: 120,
        deletions: 30,
        changedFiles: 8,
        checks: { passed: 12, failed: 0, pending: 0 },
      },
    });
  });

  it('Merge on Needs you lets this head through; a new push asks again; Don’t merge refuses', () => {
    const first = gate();
    if (first.action !== 'ask') throw new Error('expected ask');
    const q = first.askUser.questions;
    const merge = formatPlanQuestionAnswers(q, [{ questionIndex: 0, selected: ['Merge'] }]);
    expect(recordOutboundDraftAnswer(q, merge, wt(), { home })?.status).toBe('approved');
    expect(gate().action).toBe('merge');
    expect(gate({ pr: { ...PR, headSha: 'bbb' } }).action).toBe('ask');

    const again = gate({ pr: { ...PR, headSha: 'bbb' } });
    if (again.action !== 'ask') throw new Error('expected ask');
    const no = formatPlanQuestionAnswers(again.askUser.questions, [{ questionIndex: 0, selected: ["Don't merge"] }]);
    recordOutboundDraftAnswer(again.askUser.questions, no, wt(), { home });
    expect(gate({ pr: { ...PR, headSha: 'bbb' } }).action).toBe('refuse');
  });

  it('a merge the person typed in the worker chat passes for that chat’s own PR only', () => {
    person({ id: 'worker', repoPath: '/repo/app' }, 'merge');
    expect(gate().action).toBe('merge');
    expect(gate({ pr: { ...PR, number: 8 } }).action).toBe('ask');
  });

  it('"merge 7" in the orchestrator chat passes for PR 7 in its project only', () => {
    person({ id: 'orch', repoPath: '/repo/app' }, 'merge 7');
    expect(gate().action).toBe('merge');
    expect(gate({ pr: { ...PR, number: 8 } }).action).toBe('ask');
    // Same number, another project's worker under the same orchestrator.
    expect(gate({ chat: { ...worker, repoPath: '/repo/other' } }).action).toBe('ask');
  });

  it('"merge 7" in a Global orchestrator covers PR 7 of the workers under it', () => {
    person({ id: 'orch', repoPath: '__global__' }, 'merge 7');
    expect(gate().action).toBe('merge');
    expect(gate({ chat: { ...worker, ancestors: [] } }).action).toBe('ask');
  });

  it('a bare "merge" in the orchestrator chat covers its workers’ ready PRs; failing checks refuse until CI is green', () => {
    person({ id: 'orch' }, 'ok merge');
    expect(gate().action).toBe('merge');
    const red = gate({ pr: { ...PR, checks: { passed: 3, failed: 1, pending: 0 } } });
    expect(red).toMatchObject({ action: 'refuse', reason: expect.stringContaining('failing checks') });
    // A chat that orchestrator does not own.
    expect(gate({ chat: { ...worker, ancestors: [] } }).action).toBe('ask');
  });

  it('a bare "merge" in the orchestrator chat covers a worker’s draft once its CI is green', () => {
    person({ id: 'orch', repoPath: '__global__' }, 'You can just merge them');
    const draft = { ...PR, isDraft: true };
    const green = gate({ pr: draft });
    expect(green).toMatchObject({ action: 'merge', reason: expect.stringContaining('gh pr ready') });
    const red = gate({ pr: { ...draft, checks: { passed: 11, failed: 1, pending: 0 } } });
    expect(red).toMatchObject({ action: 'refuse', reason: expect.stringContaining('failing checks') });
    const running = gate({ pr: { ...draft, checks: { passed: 9, failed: 0, pending: 3 } } });
    expect(running).toMatchObject({ action: 'refuse', reason: expect.stringContaining('CI has not finished') });
    // A draft with no CI at all is not "green": the person decides.
    expect(gate({ pr: { ...draft, checks: null } }).action).toBe('ask');
  });

  it('a checkout the orchestrator took over is its worker; another orchestrator’s worker is not', () => {
    person({ id: 'lead', repoPath: '__global__' }, 'merge them');
    // Taken over from an archived run: send_to_chat made `lead` its parent (org-tools takeOverFromArchived).
    const takenOver: MergeGateChat = { id: 'w570', repoPath: '/repo/app', ancestors: ['lead', 'old-run'], ownPr: 7 };
    expect(gate({ chat: takenOver, pr: { ...PR, isDraft: true } }).action).toBe('merge');
    const peers: MergeGateChat = { id: 'w9', repoPath: '/repo/app', ancestors: ['peer-orch'], ownPr: 7 };
    expect(gate({ chat: peers }).action).toBe('ask');
  });

  it('a bare "merge" covers a worker’s own PR only, not another PR it passes to merge_gate', () => {
    person({ id: 'orch' }, 'merge them');
    expect(gate({ pr: { ...PR, number: 8 } }).action).toBe('ask');
    expect(gate({ chat: { ...worker, ownPr: null } }).action).toBe('ask');
    expect(gate()).toMatchObject({ action: 'merge', reason: expect.stringContaining('--match-head-commit aaa') });
  });

  it('a grant saved before grantedAt dates from its old one-hour length', () => {
    const minutes = (m: number) => new Date(now.getTime() + m * 60_000);
    const asked = gate({ chat: { ...worker, ancestors: [] } });
    if (asked.action !== 'ask') throw new Error('expected ask');
    const no = formatPlanQuestionAnswers(asked.askUser.questions, [{ questionIndex: 0, selected: ["Don't merge"] }]);
    recordOutboundDraftAnswer(asked.askUser.questions, no, wt(), { home, now: minutes(-40) });
    // Granted 30 minutes ago (one-hour grant), after the Don't merge 40 minutes ago: it wins.
    const legacy = { chatId: 'orch', repoPath: null, prs: [], expiresAt: minutes(30).toISOString() };
    writeFileSync(mergeGrantsPath(home), JSON.stringify({ grants: [legacy] }));
    expect(gate().action).toBe('merge');
    // Granted 50 minutes ago, before that Don't merge: it does not.
    writeFileSync(mergeGrantsPath(home), JSON.stringify({ grants: [{ ...legacy, expiresAt: minutes(10).toISOString() }] }));
    expect(gate().action).toBe('refuse');
  });

  it('Never and a later Don’t merge still win over a bare "merge"; an earlier Don’t merge does not', () => {
    const asked = gate({ chat: { ...worker, ancestors: [] } });
    if (asked.action !== 'ask') throw new Error('expected ask');
    const q = asked.askUser.questions;
    const no = formatPlanQuestionAnswers(q, [{ questionIndex: 0, selected: ["Don't merge"] }]);
    recordOutboundDraftAnswer(q, no, wt(), { home, now: new Date(now.getTime() - 60_000) });
    person({ id: 'orch' }, 'merge them');
    // The person asked again after the Don't merge: the grant wins.
    expect(gate().action).toBe('merge');
    expect(gate({ policy: 'never' }).action).toBe('refuse');
    // A grant from before the Don't merge does not, on any head of that PR.
    rmSync(mergeGrantsPath(home));
    person({ id: 'orch' }, 'merge them', new Date(now.getTime() - 2 * 60_000));
    expect(gate().action).toBe('refuse');
    // Nor on a new push: it asks, as any head after a Don't merge does.
    expect(gate({ pr: { ...PR, headSha: 'bbb' } }).action).toBe('ask');
  });

  it('a bare "merge" covers only the PRs a grant names when it names some', () => {
    person({ id: 'orch', repoPath: '__global__' }, 'merge 7');
    expect(gate({ pr: { ...PR, isDraft: true } }).action).toBe('merge');
    expect(gate({ pr: { ...PR, number: 8 } }).action).toBe('ask');
  });

  it('a PR named from another chat in the same project passes; another project asks', () => {
    person({ id: 'sibling', repoPath: '/repo/app' }, 'merge #7');
    expect(gate({ chat: { ...worker, ancestors: [] } }).action).toBe('merge');
    expect(gate({ chat: { id: 'w2', repoPath: '/repo/other', ancestors: [], ownPr: null } }).action).toBe('ask');
  });

  it('a grant lasts 24 hours', () => {
    const hours = (h: number) => new Date(now.getTime() - h * 60 * 60 * 1000);
    person({ id: 'orch' }, 'merge', hours(23));
    expect(gate().action).toBe('merge');
    rmSync(mergeGrantsPath(home));
    person({ id: 'orch' }, 'merge', hours(24));
    expect(gate().action).toBe('ask');
    expect(readMergeGrants(mergeGrantsPath(home))[0]).toMatchObject({ grantedAt: hours(24).toISOString() });
  });

  it('an answer to a draft is not a merge request, even when its question says Merge', () => {
    const first = gate();
    if (first.action !== 'ask') throw new Error('expected ask');
    const q = first.askUser.questions;
    const chat = { id: 'worker', agentBlock: { questions: q } };
    const no = formatPlanQuestionAnswers(q, [{ questionIndex: 0, selected: ["Don't merge"] }]);
    expect(person(chat, no)).toBeNull();
    // Another ask: only the picked label counts, not "merge" in the question.
    const other = [{ question: 'Merge now, or wait for review?', options: [{ label: 'Wait' }, { label: 'Now' }] }];
    const wait = formatPlanQuestionAnswers(other, [{ questionIndex: 0, selected: ['Wait'] }]);
    expect(person({ id: 'worker', agentBlock: { questions: other } }, wait)).toBeNull();
    expect(readMergeGrants(mergeGrantsPath(home))).toEqual([]);
  });
});

/** A clean rebase keeps the Merge answer; any change to the patch asks again. Real git, no seams. */
describe('mergeGate across a rebase', () => {
  let home: string;
  let repo: string;
  const now = new Date('2026-12-12T12:00:00Z');
  const chat: MergeGateChat = { id: 'worker', repoPath: '/repo/app', ancestors: [], ownPr: 7 };
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const gitIn = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const git = (...args: string[]) => gitIn(repo, ...args);
  const lines = (edit: Record<number, string> = {}) =>
    Array.from({ length: 40 }, (_, i) => edit[i + 1] ?? String(i + 1)).join('\n') + '\n';
  const commit = (file: string, body: string, msg: string) => {
    writeFileSync(join(repo, file), body);
    git('add', file);
    git('commit', '-q', '-m', msg);
    return git('rev-parse', 'HEAD');
  };
  const gate = (headSha: string, at = now) =>
    mergeGate({ policy: 'ask', chat, pr: { ...PR, headSha }, worktreePath: repo, home, now: at });
  /** The merge draft the gate wrote for this head. */
  const draftFor = (headSha: string) =>
    Object.values(readOutboundDrafts('merge', outboundDraftsPath('merge', home)).drafts).find(
      (d) => (d as { headSha?: string }).headSha === headSha,
    ) as (MergeDraft & { headSha: string; carriedFrom?: string; patchId?: string }) | undefined;
  /** Commit `edit` on main, push it to the forge, rebase f onto it, and return f's new head. */
  const moveMainAndRebase = (edit: Record<number, string>, msg = 'main moves') => {
    git('checkout', '-q', 'main');
    commit('a.txt', lines(edit), msg);
    git('push', '-q', 'origin', 'main');
    git('checkout', '-q', 'f');
    git('rebase', '-q', 'main');
    return git('rev-parse', 'HEAD');
  };
  /** The asks the gate showed, by head, so a test can answer one later. */
  const asks = new Map<string, Extract<ReturnType<typeof mergeGate>, { action: 'ask' }>['askUser']['questions']>();
  const ask = (headSha: string, at = now) => {
    const asked = gate(headSha, at);
    if (asked.action !== 'ask') throw new Error(`expected ask, got ${asked.action}`);
    asks.set(headSha, asked.askUser.questions);
  };
  /** The person answers the pending ask for this head (Merge or Don't merge) at `at`. */
  const answer = (headSha: string, label: 'Merge' | "Don't merge", at = now) => {
    const q = asks.get(headSha)!;
    const text = formatPlanQuestionAnswers(q, [{ questionIndex: 0, selected: [label] }]);
    expect(recordOutboundDraftAnswer(q, text, repo, { home, now: at })?.status).toBe(label === 'Merge' ? 'approved' : 'declined');
  };
  /** The person taps Merge (or Don't merge) on the ask for this head. */
  const approve = (headSha: string, label: 'Merge' | "Don't merge" = 'Merge', at = now) => {
    ask(headSha, at);
    answer(headSha, label, at);
  };
  const minutes = (n: number) => new Date(now.getTime() + n * 60_000);

  /** The forge is a bare `origin`. main: a.txt; branch f edits line 30 (the approved head). */
  let approved: string;
  let origin: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'sideboard-merge-rebase-'));
    repo = join(home, 'repo');
    origin = join(home, 'origin.git');
    mkdirSync(repo);
    gitIn(home, 'init', '-q', '--bare', '-b', 'main', origin);
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    git('config', 'commit.gpgsign', 'false');
    git('remote', 'add', 'origin', origin);
    commit('a.txt', lines(), 'init');
    git('push', '-q', '-u', 'origin', 'main');
    git('checkout', '-q', '-b', 'f');
    approved = commit('a.txt', lines({ 30: 'thirty' }), 'feat: thirty');
    approve(approved);
    git('checkout', '-q', 'main');
  });
  afterEach(() => {
    patchHook.current = null;
    rmSync(home, { recursive: true, force: true });
  });

  it('a clean rebase onto a moved main carries the Merge answer, and records the head it came from', () => {
    const rebased = moveMainAndRebase({ 2: 'two' });
    expect(rebased).not.toBe(approved);

    expect(gate(rebased)).toEqual({
      action: 'merge',
      reason: `The person tapped Merge on ${approved.slice(0, 7)}. This head has the same patch (a clean rebase).`,
    });
    const carried = draftFor(rebased);
    expect(carried).toMatchObject({ status: 'approved', carriedFrom: approved, answeredAt: now.toISOString() });
    expect(carried?.patchId).toMatch(/^[0-9a-f]{40}$/);
    // A second rebase carries from the carried draft.
    expect(gate(moveMainAndRebase({ 2: 'two', 5: 'five' }, 'main moves again')).action).toBe('merge');
  });

  it('an extra commit after the approval asks again', () => {
    git('checkout', '-q', 'f');
    const extra = commit('a.txt', lines({ 30: 'thirty', 31: 'thirty-one' }), 'one more');
    expect(gate(extra).action).toBe('ask');
    // Rebasing that onto a moved main still asks: the patch is not the approved one.
    expect(gate(moveMainAndRebase({ 2: 'two' })).action).toBe('ask');
  });

  it('a conflict resolution that changes the diff asks again', () => {
    commit('a.txt', lines({ 30: 'THIRTY' }), 'main edits the same line');
    git('checkout', '-q', 'f');
    expect(() => git('rebase', '-q', 'main')).toThrow();
    writeFileSync(join(repo, 'a.txt'), lines({ 30: 'thirty, THIRTY' }));
    git('add', 'a.txt');
    git('-c', 'core.editor=true', 'rebase', '--continue');
    const resolved = git('rev-parse', 'HEAD');
    expect(gate(resolved).action).toBe('ask');
    expect(draftFor(resolved)?.status).toBe('pending');
  });

  it('asks again when the approved head can no longer be read', () => {
    const rebased = moveMainAndRebase({ 2: 'two' });
    rmSync(join(repo, '.git', 'ORIG_HEAD'), { force: true });
    git('reflog', 'expire', '--expire=now', '--all');
    git('gc', '-q', '--prune=now');
    expect(() => git('cat-file', '-e', `${approved}^{commit}`)).toThrow();
    expect(gate(rebased).action).toBe('ask');
  });

  it("a Don't merge on a later head of the PR stops an earlier Merge from carrying", () => {
    git('checkout', '-q', 'f');
    const later = commit('a.txt', lines({ 30: 'thirty', 31: 'thirty-one' }), 'one more');
    approve(later, "Don't merge", minutes(1));
    // Back to the approved patch, rebased onto a moved main.
    git('reset', '-q', '--hard', approved);
    expect(gate(moveMainAndRebase({ 2: 'two' }), minutes(2)).action).toBe('ask');
  });

  it('a whitespace-only change to the patch asks again (a re-indent can change what code does)', () => {
    git('checkout', '-q', '-b', 'g');
    const reindented = commit('a.txt', lines({ 30: '    thirty' }), 'feat: thirty, indented');
    expect(gate(reindented).action).toBe('ask');
  });

  it('compares against the forge’s base tip, not a stale local origin/main', () => {
    // The forge's main adds line 2; this clone's origin/main still points at init.
    const init = git('rev-parse', 'main');
    git('checkout', '-q', '--detach', 'main');
    const moved = commit('a.txt', lines({ 2: 'two' }), 'main moves');
    git('push', '-q', 'origin', `${moved}:refs/heads/main`);
    git('update-ref', 'refs/remotes/origin/main', init);
    // f rebases onto the forge's main, then reverts its line 2: against init that is the approved patch.
    git('checkout', '-q', 'f');
    git('rebase', '-q', moved);
    const reverts = commit('a.txt', lines({ 30: 'thirty' }), 'revert line 2');
    expect(gate(reverts).action).toBe('ask');
  });

  it('fetches a base tip the clone does not have yet; asks when the forge cannot be read', () => {
    const rebased = moveMainAndRebase({ 2: 'two' });
    // Another clone moves the forge's main past what this clone has.
    const other = join(home, 'other');
    gitIn(home, 'clone', '-q', origin, other);
    writeFileSync(join(other, 'b.txt'), 'b\n');
    gitIn(other, 'add', 'b.txt');
    gitIn(other, '-c', 'user.name=O', '-c', 'user.email=o@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'b');
    gitIn(other, 'push', '-q', 'origin', 'main');
    const forgeTip = gitIn(other, 'rev-parse', 'HEAD');
    expect(() => git('cat-file', '-e', `${forgeTip}^{commit}`)).toThrow();
    expect(gate(rebased).action).toBe('merge');
    git('cat-file', '-e', `${forgeTip}^{commit}`);

    // Another clean rebase, but the forge is gone: its base tip cannot be read.
    git('checkout', '-q', 'main');
    commit('a.txt', lines({ 2: 'two', 5: 'five' }), 'main moves again');
    git('checkout', '-q', 'f');
    git('rebase', '-q', 'main');
    git('remote', 'remove', 'origin');
    expect(gate(git('rev-parse', 'HEAD')).action).toBe('ask');
  });

  it("a Don't merge after a carry stops the carried head from merging", () => {
    const rebased = moveMainAndRebase({ 2: 'two' });
    expect(gate(rebased, minutes(1)).action).toBe('merge');
    // A later push on the PR, and the person declines it.
    const extra = commit('a.txt', lines({ 2: 'two', 30: 'thirty', 31: 'thirty-one' }), 'one more');
    approve(extra, "Don't merge", minutes(2));
    // The agent force-pushes back to the carried head.
    expect(gate(rebased, minutes(3)).action).toBe('ask');
    expect(draftFor(rebased)?.status).toBe('pending');
  });

  it("a Don't merge recorded while the gate compares patches wins", () => {
    git('checkout', '-q', 'f');
    const extra = commit('a.txt', lines({ 30: 'thirty', 31: 'thirty-one' }), 'one more');
    ask(extra, minutes(1));
    git('reset', '-q', '--hard', approved);
    const rebased = moveMainAndRebase({ 2: 'two' });
    patchHook.current = () => {
      patchHook.current = null;
      answer(extra, "Don't merge", minutes(2));
    };
    expect(gate(rebased, minutes(3)).action).toBe('ask');
    expect(draftFor(extra)?.status).toBe('declined');
    expect(draftFor(rebased)?.status).toBe('pending');
  });

  it('a submodule pointer change asks again, even with diff.ignoreSubmodules=all', () => {
    git('config', 'diff.ignoreSubmodules', 'all');
    const init = git('rev-parse', 'main');
    const link = (sha: string, msg: string) => {
      git('checkout', '-q', '--detach', init);
      writeFileSync(join(repo, 'a.txt'), lines({ 30: 'thirty' }));
      git('add', 'a.txt');
      git('update-index', '--add', '--cacheinfo', `160000,${sha},vendor`);
      git('commit', '-q', '-m', msg);
      return git('rev-parse', 'HEAD');
    };
    const pinned = link(init, 'pin vendor');
    approve(pinned);
    const bumped = link(approved, 'bump vendor');
    expect(gate(bumped).action).toBe('ask');
  });
});

/** The tool path: the project's setting from app settings, and the chat's orchestrator chain from the store. */
describe('runMergeGate', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sideboard-merge-tool-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app'));
    vi.stubEnv('HOME', dir);
    mkdirSync(join(dir, 'wt'), { recursive: true });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('asks for an orchestrator-started merge and passes one the person typed in the orchestrator or its quota continuation', async () => {
    const { createEmptyThread, writeThread } = await import('./thread-store.js');
    const { runMergeGate } = await import('../mcp/merge-gate-tool.js');
    const { updateProjectProfileSettings } = await import('./app-settings.js');
    const repo = join(dir, 'repo');
    const orch = createEmptyThread({
      title: 'Orchestrator',
      sourceType: 'orchestration',
      sourceRef: 'main',
      branchName: 'orch',
      worktreePath: join(dir, 'orch'),
      repoPath: repo,
      agent: 'claude',
    });
    writeThread(orch);
    const worker = createEmptyThread({
      title: 'Worker',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/w',
      worktreePath: join(dir, 'wt'),
      repoPath: repo,
      agent: 'claude',
    });
    worker.parentThreadId = orch.id;
    worker.prUrl = 'https://github.com/o/r/pull/7';
    writeThread(worker);
    const fetchPr = vi.fn(async () => PR);

    const asked = await runMergeGate(worker, { fetchPr });
    expect(asked).toMatchObject({ action: 'ask', pr: 7 });
    expect(fetchPr).toHaveBeenCalledWith(join(dir, 'wt'), 'https://github.com/o/r/pull/7');

    recordPersonMergeRequest(orch, 'merge 7');
    expect(await runMergeGate(worker, { fetchPr })).toMatchObject({ action: 'merge' });

    // The orchestrator hit a quota limit; the person types in its continuation.
    const continued = createEmptyThread({
      title: 'Orchestrator (continued)',
      sourceType: 'orchestration',
      sourceRef: 'main',
      branchName: 'orch',
      worktreePath: join(dir, 'orch'),
      repoPath: repo,
      agent: 'codex',
    });
    continued.parentThreadId = orch.id;
    continued.quotaContinuedFromId = orch.id;
    writeThread(continued);
    writeThread({ ...orch, status: 'archived', quotaContinuationIds: [continued.id] });
    const eight = { ...PR, number: 8 };
    expect(await runMergeGate(worker, { fetchPr: async () => eight })).toMatchObject({ action: 'ask' });
    // A bare "merge" covers only chats under that orchestrator, so this needs the continuation link.
    recordPersonMergeRequest(continued, 'ok merge');
    expect(await runMergeGate(worker, { fetchPr: async () => eight })).toMatchObject({ action: 'merge' });

    updateProjectProfileSettings(repo, { outbound: { merge: 'never' } });
    expect(await runMergeGate(worker, { fetchPr })).toMatchObject({ action: 'refuse' });
  });

  it('follows the all-projects merge setting unless the project sets its own', async () => {
    const { createEmptyThread, writeThread } = await import('./thread-store.js');
    const { runMergeGate } = await import('../mcp/merge-gate-tool.js');
    const { updateDefaultsSettings, updateProjectProfileSettings } = await import('./app-settings.js');
    const repo = join(dir, 'repo');
    const worker = createEmptyThread({
      title: 'Worker',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/w',
      worktreePath: join(dir, 'wt'),
      repoPath: repo,
      agent: 'claude',
    });
    worker.prUrl = 'https://github.com/o/r/pull/7';
    writeThread(worker);
    const fetchPr = vi.fn(async () => PR);

    updateDefaultsSettings({ outbound: { merge: 'never' } });
    expect(await runMergeGate(worker, { fetchPr })).toMatchObject({ action: 'refuse' });
    updateDefaultsSettings({ outbound: { merge: 'allow' } });
    expect(await runMergeGate(worker, { fetchPr })).toMatchObject({ action: 'merge' });
    updateProjectProfileSettings(repo, { outbound: { merge: 'ask' } });
    expect(await runMergeGate(worker, { fetchPr })).toMatchObject({ action: 'ask' });
  });
});
