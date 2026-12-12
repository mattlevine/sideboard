import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatPlanQuestionAnswers } from '../plan/ask-user.js';
import { recordOutboundDraftAnswer, type CommentInput } from '../store/outbound-drafts.js';
import type { Thread } from '../types/thread.js';
import { postCommentThroughGate } from './github-tools.js';

const json = (result: { content: Array<{ type: string; text: string }> }) => JSON.parse(result.content[0]!.text);

describe('comment tools post through the post setting', () => {
  let home = '';
  let thread: Thread;
  const comment: CommentInput = { service: 'github', target: 'acme/app#3', pr: 3, repo: 'acme/app', body: 'LGTM' };

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'sb-comment-tool-')));
    const wt = join(home, 'wt');
    mkdirSync(wt, { recursive: true });
    thread = { id: 't1', repoPath: join(home, 'repo'), worktreePath: wt } as Thread;
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('ask sends nothing and returns the ask; Post sends once', async () => {
    const send = vi.fn(async () => ({ body: 'LGTM', url: 'https://github.com/acme/app/issues/3#c1' }));
    const asked = json(await postCommentThroughGate(comment, send, { thread, policy: 'ask', home }));
    expect(send).not.toHaveBeenCalled();
    expect(asked).toMatchObject({ posted: false, action: 'ask', next: expect.stringMatching(/ask_user/) });

    const q = asked.askUser.questions;
    recordOutboundDraftAnswer(q, formatPlanQuestionAnswers(q, [{ questionIndex: 0, selected: ['Post'] }]), thread.worktreePath, { home });
    const sent = json(await postCommentThroughGate(comment, send, { thread, policy: 'ask', home }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(sent).toEqual({ body: 'LGTM', url: 'https://github.com/acme/app/issues/3#c1' });

    // A retry after it posted does not post it twice.
    const again = json(await postCommentThroughGate(comment, send, { thread, policy: 'ask', home }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(again).toMatchObject({ posted: false, action: 'refuse' });
  });

  it('allow sends directly; never refuses with the reason', async () => {
    const send = vi.fn(async () => ({ ok: true }));
    expect(json(await postCommentThroughGate(comment, send, { thread, policy: 'allow', home }))).toEqual({ ok: true });
    const refused = json(await postCommentThroughGate(comment, send, { thread, policy: 'never', home }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(refused).toMatchObject({ posted: false, action: 'refuse', reason: expect.stringMatching(/Never/) });
  });
});
