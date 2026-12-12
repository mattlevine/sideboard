import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatPlanQuestionAnswers } from '../plan/ask-user.js';
import { POST_DRAFT_APPROVE, POST_DRAFT_DECLINE, POST_DRAFT_HEADER } from '../store/outbound-autonomy.js';
import { postDraftsPath, readPostDrafts, recordPostDraftAnswerQuietly } from '../store/post-drafts.js';
import { createEmptyThread, writeThread } from '../store/thread-store.js';
import { Orchestrator } from './orchestrator.js';

/** Only a person approves a post draft. An agent's send_to_chat goes through Orchestrator.send. */
describe('post answer from an orchestrator send', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sideboard-post-answer-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app'));
    vi.stubEnv('HOME', dir);
    mkdirSync(join(dir, 'wt'), { recursive: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not approve the draft; the person path does', async () => {
    const text = 'Posting to X now asks first.';
    const questions = [
      {
        header: POST_DRAFT_HEADER,
        question: text,
        multiSelect: false,
        options: [{ label: POST_DRAFT_APPROVE }, { label: POST_DRAFT_DECLINE }],
      },
    ];
    const path = postDraftsPath(dir);
    mkdirSync(join(dir, '.sideboard'), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({
        drafts: { d: { id: 'd', pr: 7, repo: 'r', text, status: 'pending', createdAt: '2026-12-11T00:00:00Z' } },
      }),
    );
    const thread = createEmptyThread({
      title: 'Announce',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/announce',
      worktreePath: join(dir, 'wt'),
      repoPath: join(dir, 'repo'),
      agent: 'claude',
    });
    thread.agentBlock = { source: 'ask_user', reason: text, at: '2026-12-11T00:00:00Z', onScreen: true, questions };
    writeThread(thread);
    const orch = new Orchestrator();
    (orch as unknown as { armDrain: (id: string) => void }).armDrain = vi.fn();

    const reply = formatPlanQuestionAnswers(questions, [{ questionIndex: 0, selected: [POST_DRAFT_APPROVE] }]);
    await orch.send(thread.id, reply);
    expect(readPostDrafts(path).drafts.d?.status).toBe('pending');

    recordPostDraftAnswerQuietly(questions, reply);
    expect(readPostDrafts(path).drafts.d?.status).toBe('approved');
  });
});
