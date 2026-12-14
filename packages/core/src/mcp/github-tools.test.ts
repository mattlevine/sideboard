import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatPlanQuestionAnswers } from '../plan/ask-user.js';
import type { AppSettings } from '../store/app-settings.js';
import type { OutboundPolicy } from '../store/outbound-autonomy.js';
import { recordOutboundDraftAnswer, type CommentInput } from '../store/outbound-drafts.js';
import type { Thread } from '../types/thread.js';
import { postCommentThroughGate, postGitHubComment } from './github-tools.js';

const gh = vi.hoisted(() => ({
  writeGitHubPullRequest: vi.fn(async () => ({ ok: 'pr' })),
  commentGitHubIssue: vi.fn(async () => ({ ok: 'issue' })),
}));
// No real `gh`: the repo resolves to acme/app, and the senders are spies.
vi.mock('../integrations/github-issues.js', async (importActual) => ({
  ...(await importActual<typeof import('../integrations/github-issues.js')>()),
  commentGitHubIssue: gh.commentGitHubIssue,
  resolveGitHubIssueRepo: vi.fn(async (repoPath?: string) => ({ cwd: repoPath ?? '', slug: 'acme/app', repoArgs: [] })),
}));
vi.mock('../integrations/github-pr-comments.js', async (importActual) => ({
  ...(await importActual<typeof import('../integrations/github-pr-comments.js')>()),
  writeGitHubPullRequest: gh.writeGitHubPullRequest,
}));
vi.mock('../integrations/issues.js', async (importActual) => ({
  ...(await importActual<typeof import('../integrations/issues.js')>()),
  cursorIssuesUnavailableReason: vi.fn(async () => null),
}));

const json = (result: { content: Array<{ type: string; text: string }> }) => JSON.parse(result.content[0]!.text);

describe('comment tools post through the comment setting', () => {
  let home = '';
  let repo = '';
  let thread: Thread;
  const comment: CommentInput = { service: 'github', target: 'acme/app#3', pr: 3, repo: 'acme/app', body: 'LGTM' };
  /** The comment setting per project path. */
  const settings = (posts: Record<string, OutboundPolicy>) =>
    ({
      projects: Object.fromEntries(Object.entries(posts).map(([path, comment]) => [path, { outbound: { comment } }])),
      defaults: {},
    }) as Pick<AppSettings, 'projects' | 'defaults'>;
  const call = (send: () => Promise<unknown>, posts: Record<string, OutboundPolicy> = {}, repoPath?: string) =>
    postCommentThroughGate(comment, send, { thread, settings: settings(posts), home, repoPath }).then(json);

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'sb-comment-tool-')));
    repo = join(home, 'repo');
    const wt = join(home, 'wt');
    mkdirSync(wt, { recursive: true });
    thread = { id: 't1', repoPath: repo, worktreePath: wt } as Thread;
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function approve(asked: { askUser: { questions: Parameters<typeof recordOutboundDraftAnswer>[0] } }) {
    const q = asked.askUser.questions!;
    const reply = formatPlanQuestionAnswers([...q], [{ questionIndex: 0, selected: ['Post'] }]);
    expect(recordOutboundDraftAnswer(q, reply, thread.worktreePath, { home })?.status).toBe('approved');
  }

  it('ask sends nothing and returns the ask; Post sends once', async () => {
    const send = vi.fn(async () => ({ body: 'LGTM', url: 'https://github.com/acme/app/issues/3#c1' }));
    const asked = await call(send);
    expect(send).not.toHaveBeenCalled();
    expect(asked).toMatchObject({ posted: false, action: 'ask', next: expect.stringMatching(/ask_user/) });

    approve(asked);
    expect(await call(send)).toEqual({ body: 'LGTM', url: 'https://github.com/acme/app/issues/3#c1' });
    expect(send).toHaveBeenCalledTimes(1);

    // A retry after it posted does not post it twice.
    expect(await call(send)).toMatchObject({ posted: false, action: 'refuse' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('two overlapping calls on one approval send once', async () => {
    approve(await call(vi.fn()));
    let release!: () => void;
    const send = vi.fn(() => new Promise((resolve) => (release = () => resolve({ ok: true }))));
    const both = Promise.all([call(send), call(send)]);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    release();
    const results = await both;
    expect(send).toHaveBeenCalledTimes(1);
    expect(results).toContainEqual({ ok: true });
    expect(results).toContainEqual(expect.objectContaining({ posted: false, reason: expect.stringMatching(/Another call is sending/) }));
  });

  it('a failed send can be retried once more', async () => {
    approve(await call(vi.fn()));
    const send = vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce({ ok: true });
    await expect(call(send)).rejects.toThrow('network');
    expect(await call(send)).toEqual({ ok: true });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('allow sends directly; never refuses with the reason', async () => {
    const send = vi.fn(async () => ({ ok: true }));
    expect(await call(send, { [repo]: 'allow' })).toEqual({ ok: true });
    expect(await call(send, { [repo]: 'never' })).toMatchObject({ posted: false, action: 'refuse', reason: expect.stringMatching(/Never/) });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('follows comment, not announce (public posts)', async () => {
    const send = vi.fn(async () => ({ ok: true }));
    const project = (outbound: Record<string, OutboundPolicy>) =>
      ({ projects: { [repo]: { outbound } }, defaults: {} }) as unknown as Pick<AppSettings, 'projects' | 'defaults'>;
    const run = (outbound: Record<string, OutboundPolicy>) =>
      postCommentThroughGate(comment, send, { thread, settings: project(outbound), home }).then(json);
    // X allowed, comments ask: the comment still asks.
    expect(await run({ announce: 'allow', comment: 'ask' })).toMatchObject({ posted: false, action: 'ask' });
    expect(await run({ announce: 'allow' })).toMatchObject({ posted: false, action: 'ask' });
    // X asks, comments allowed: the comment sends.
    expect(await run({ announce: 'ask', comment: 'allow' })).toEqual({ ok: true });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("an explicit repoPath uses the destination's setting too: its Never wins over the caller's Allow", async () => {
    const other = join(home, 'other');
    mkdirSync(other, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: other });
    const send = vi.fn(async () => ({ ok: true }));
    expect(await call(send, { [repo]: 'allow', [other]: 'never' }, other)).toMatchObject({
      posted: false,
      action: 'refuse',
      reason: expect.stringMatching(/Never/),
    });
    expect(await call(send, { [repo]: 'allow', [other]: 'allow' }, other)).toEqual({ ok: true });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('github_comment posts PR comments and reviews through the comment setting', () => {
  let home = '';
  let repo = '';
  let thread: Thread;
  const settings = (comment: OutboundPolicy) =>
    ({ projects: { [repo]: { outbound: { comment, announce: 'allow' } } }, defaults: {} }) as Pick<AppSettings, 'projects' | 'defaults'>;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'sb-pr-review-')));
    repo = join(home, 'repo');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const wt = join(home, 'wt');
    mkdirSync(wt, { recursive: true });
    thread = { id: 't1', repoPath: repo, worktreePath: wt } as Thread;
    gh.writeGitHubPullRequest.mockClear();
    gh.commentGitHubIssue.mockClear();
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const post = (review: 'comment' | 'approve' | 'request_changes' | undefined, comment: OutboundPolicy) =>
    postGitHubComment(
      { id: 'https://github.com/acme/app/pull/12', body: 'Blocking: the migration loosens Never.', review, repoPath: repo },
      { thread, settings: settings(comment), home },
    ).then(json);

  it.each(['comment', 'approve', 'request_changes'] as const)('Never blocks a PR %s, even with public posts allowed', async (review) => {
    expect(await post(review, 'never')).toMatchObject({ posted: false, action: 'refuse', reason: expect.stringMatching(/Never/) });
    expect(gh.writeGitHubPullRequest).not.toHaveBeenCalled();
  });

  it('Ask drafts the review, naming its kind, and sends nothing', async () => {
    const asked = await post('request_changes', 'ask');
    expect(asked).toMatchObject({ posted: false, action: 'ask' });
    expect(asked.askUser.questions[0].options[0].description).toMatch(/acme\/app#12 \(review: request changes\) on GitHub/);
    expect(gh.writeGitHubPullRequest).not.toHaveBeenCalled();
  });

  it('Allow submits the review with gh pr, and an issue comment stays an issue comment', async () => {
    expect(await post('approve', 'allow')).toEqual({ ok: 'pr' });
    expect(gh.writeGitHubPullRequest).toHaveBeenCalledWith(
      { id: 'https://github.com/acme/app/pull/12', body: 'Blocking: the migration loosens Never.', review: 'approve' },
      { repoPath: repo },
    );
    expect(
      await postGitHubComment({ id: '#3', body: 'Fixed.', repoPath: repo }, { thread, settings: settings('allow'), home }).then(json),
    ).toEqual({ ok: 'issue' });
    expect(gh.commentGitHubIssue).toHaveBeenCalledTimes(1);
  });
});
