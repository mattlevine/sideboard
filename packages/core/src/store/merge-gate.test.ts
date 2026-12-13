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
import { outboundDraftsPath, outboundDraftView, readOutboundDrafts, recordOutboundDraftAnswer } from './outbound-drafts.js';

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

  it('a bare "merge" in the orchestrator chat covers its workers’ ready PRs', () => {
    person({ id: 'orch' }, 'ok merge');
    expect(gate().action).toBe('merge');
    expect(gate({ pr: { ...PR, isDraft: true } }).action).toBe('ask');
    expect(gate({ pr: { ...PR, checks: { passed: 3, failed: 1, pending: 0 } } }).action).toBe('ask');
    // A chat that orchestrator does not own.
    expect(gate({ chat: { ...worker, ancestors: [] } }).action).toBe('ask');
  });

  it('a PR named from another chat in the same project passes; another project asks', () => {
    person({ id: 'sibling', repoPath: '/repo/app' }, 'merge #7');
    expect(gate({ chat: { ...worker, ancestors: [] } }).action).toBe('merge');
    expect(gate({ chat: { id: 'w2', repoPath: '/repo/other', ancestors: [], ownPr: null } }).action).toBe('ask');
  });

  it('a grant expires after an hour', () => {
    person({ id: 'worker' }, 'merge', new Date(now.getTime() - 61 * 60 * 1000));
    expect(gate().action).toBe('ask');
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
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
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
  const drafts = () => Object.values(readOutboundDrafts('merge', outboundDraftsPath('merge', home)).drafts);
  /** The person taps Merge on the ask for this head. */
  const approve = (headSha: string, answer = 'Merge') => {
    const asked = gate(headSha);
    if (asked.action !== 'ask') throw new Error(`expected ask, got ${asked.action}`);
    const q = asked.askUser.questions;
    const text = formatPlanQuestionAnswers(q, [{ questionIndex: 0, selected: [answer] }]);
    expect(recordOutboundDraftAnswer(q, text, repo, { home, now })?.status).toBe(answer === 'Merge' ? 'approved' : 'declined');
  };

  /** main: a.txt; branch f edits line 30 (the approved head); then main moves. */
  let approved: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'sideboard-merge-rebase-'));
    repo = join(home, 'repo');
    mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    git('config', 'commit.gpgsign', 'false');
    commit('a.txt', lines(), 'init');
    git('checkout', '-q', '-b', 'f');
    approved = commit('a.txt', lines({ 30: 'thirty' }), 'feat: thirty');
    approve(approved);
    git('checkout', '-q', 'main');
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('a clean rebase onto a moved main carries the Merge answer, and records the head it came from', () => {
    commit('a.txt', lines({ 2: 'two' }), 'main moves');
    git('checkout', '-q', 'f');
    git('rebase', '-q', 'main');
    const rebased = git('rev-parse', 'HEAD');
    expect(rebased).not.toBe(approved);

    expect(gate(rebased)).toEqual({
      action: 'merge',
      reason: `The person tapped Merge on ${approved.slice(0, 7)}. This head has the same patch (a clean rebase).`,
    });
    const carried = drafts().find((d) => (d as { headSha?: string }).headSha === rebased);
    expect(carried).toMatchObject({ status: 'approved', carriedFrom: approved, answeredAt: now.toISOString() });
    expect((carried as { patchId?: string }).patchId).toMatch(/^[0-9a-f]{40}$/);
    // A second rebase carries from the carried draft.
    git('checkout', '-q', 'main');
    commit('a.txt', lines({ 2: 'two', 5: 'five' }), 'main moves again');
    git('checkout', '-q', 'f');
    git('rebase', '-q', 'main');
    expect(gate(git('rev-parse', 'HEAD')).action).toBe('merge');
  });

  it('an extra commit after the approval asks again', () => {
    git('checkout', '-q', 'f');
    const extra = commit('a.txt', lines({ 30: 'thirty', 31: 'thirty-one' }), 'one more');
    expect(gate(extra).action).toBe('ask');
    // Rebasing that onto a moved main still asks: the patch is not the approved one.
    git('checkout', '-q', 'main');
    commit('a.txt', lines({ 2: 'two' }), 'main moves');
    git('checkout', '-q', 'f');
    git('rebase', '-q', 'main');
    expect(gate(git('rev-parse', 'HEAD')).action).toBe('ask');
  });

  it('a conflict resolution that changes the diff asks again', () => {
    commit('a.txt', lines({ 30: 'THIRTY' }), 'main edits the same line');
    git('checkout', '-q', 'f');
    expect(() => git('rebase', '-q', 'main')).toThrow();
    writeFileSync(join(repo, 'a.txt'), lines({ 30: 'thirty, THIRTY' }));
    git('add', 'a.txt');
    execFileSync('git', ['rebase', '--continue'], { cwd: repo, env: { ...env, GIT_EDITOR: 'true' }, stdio: 'ignore' });
    const resolved = git('rev-parse', 'HEAD');
    expect(gate(resolved).action).toBe('ask');
    expect(drafts().find((d) => (d as { headSha?: string }).headSha === resolved)?.status).toBe('pending');
  });

  it('asks again when the approved head can no longer be read', () => {
    commit('a.txt', lines({ 2: 'two' }), 'main moves');
    git('checkout', '-q', 'f');
    git('rebase', '-q', 'main');
    const rebased = git('rev-parse', 'HEAD');
    rmSync(join(repo, '.git', 'ORIG_HEAD'), { force: true });
    git('reflog', 'expire', '--expire=now', '--all');
    git('gc', '-q', '--prune=now');
    expect(() => git('cat-file', '-e', `${approved}^{commit}`)).toThrow();
    expect(gate(rebased).action).toBe('ask');
  });

  it("a Don't merge on a later head of the PR stops an earlier Merge from carrying", () => {
    git('checkout', '-q', 'f');
    const later = commit('a.txt', lines({ 30: 'thirty', 31: 'thirty-one' }), 'one more');
    approve(later, "Don't merge");
    // Back to the approved patch, rebased onto a moved main.
    git('reset', '-q', '--hard', approved);
    git('checkout', '-q', 'main');
    commit('a.txt', lines({ 2: 'two' }), 'main moves');
    git('checkout', '-q', 'f');
    git('rebase', '-q', 'main');
    expect(gate(git('rev-parse', 'HEAD'), new Date(now.getTime() + 60_000)).action).toBe('ask');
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
});
