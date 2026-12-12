import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatPlanQuestionAnswers } from '../plan/ask-user.js';
import { OUTBOUND_DRAFT_ASKS, type OutboundDraftKind } from '../store/outbound-autonomy.js';
import { outboundDraftsPath, readOutboundDrafts, recordOutboundDraftAnswerQuietly } from '../store/outbound-drafts.js';
import { mergeGrantsPath, readMergeGrants } from '../store/merge-gate.js';
import { recordPersonSend } from '../store/person-send.js';
import { createEmptyThread, writeThread } from '../store/thread-store.js';
import { Orchestrator } from './orchestrator.js';

/**
 * Only a person approves a draft that would leave this Mac. An agent's
 * send_to_chat (an orchestrator replying "Post", "Upload", or "Merge", or
 * telling a worker to merge) goes through Orchestrator.send, which records
 * nothing.
 */
describe('draft answer from an orchestrator send', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sideboard-draft-answer-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app'));
    vi.stubEnv('HOME', dir);
    mkdirSync(join(dir, 'wt'), { recursive: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const DRAFTS: Record<OutboundDraftKind, (text: string) => Record<string, unknown>> = {
    post: (text) => ({
      id: 'd',
      pr: 7,
      repo: 'r',
      text,
      worktreePath: join(dir, 'wt'),
      status: 'pending',
      createdAt: '2026-12-11T00:00:00Z',
    }),
    image: (caption) => ({
      id: 'd',
      pr: 7,
      repo: 'r',
      caption,
      images: [{ path: join(dir, 'wt', 'shot.png'), sha256: 'abc' }],
      worktreePath: join(dir, 'wt'),
      status: 'pending',
      createdAt: '2026-12-11T00:00:00Z',
    }),
    merge: (question) => ({
      id: 'd',
      pr: 7,
      repo: 'r',
      question,
      title: 't',
      base: 'main',
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      checks: null,
      worktreePath: join(dir, 'wt'),
      status: 'pending',
      createdAt: '2026-12-11T00:00:00Z',
    }),
    comment: (text) => ({
      id: 'd',
      pr: 7,
      repo: 'r',
      service: 'github',
      target: 'r#7',
      text,
      worktreePath: join(dir, 'wt'),
      status: 'pending',
      createdAt: '2026-12-11T00:00:00Z',
    }),
  };

  const TEXT: Record<OutboundDraftKind, string> = {
    post: 'Posting to X now asks first.',
    image: 'The Settings card',
    merge: 'Merge PR #7 “t” into main?',
    comment: 'Fixed in the next release.',
  };

  function workerThread(): ReturnType<typeof createEmptyThread> {
    return createEmptyThread({
      title: 'Outbound',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/outbound',
      worktreePath: join(dir, 'wt'),
      repoPath: join(dir, 'repo'),
      agent: 'claude',
    });
  }

  it.each(['post', 'image', 'merge'] as const)('does not approve a %s draft; the person path does', async (kind) => {
    const ask = OUTBOUND_DRAFT_ASKS[kind];
    const text = TEXT[kind];
    const questions = [
      {
        header: ask.header,
        question: text,
        multiSelect: false,
        options: [{ label: ask.approve }, { label: ask.decline }],
      },
    ];
    const path = outboundDraftsPath(kind, dir);
    mkdirSync(join(dir, '.sideboard'), { recursive: true });
    writeFileSync(path, JSON.stringify({ drafts: { d: DRAFTS[kind](text) } }));
    const thread = workerThread();
    thread.agentBlock = { source: 'ask_user', reason: text, at: '2026-12-11T00:00:00Z', onScreen: true, questions };
    writeThread(thread);
    const orch = new Orchestrator();
    (orch as unknown as { armDrain: (id: string) => void }).armDrain = vi.fn();

    const reply = formatPlanQuestionAnswers(questions, [{ questionIndex: 0, selected: [ask.approve] }]);
    await orch.send(thread.id, reply);
    expect(readOutboundDrafts(kind, path).drafts.d?.status).toBe('pending');

    recordOutboundDraftAnswerQuietly(questions, reply, thread.worktreePath);
    expect(readOutboundDrafts(kind, path).drafts.d?.status).toBe('approved');
  });

  it('an orchestrator telling a worker to merge grants nothing; the person typing it does', async () => {
    const thread = workerThread();
    writeThread(thread);
    const orch = new Orchestrator();
    (orch as unknown as { armDrain: (id: string) => void }).armDrain = vi.fn();

    await orch.send(thread.id, 'Merge PR.');
    await orch.send(thread.id, 'The person said merge 7. Merge it now.');
    expect(readMergeGrants(mergeGrantsPath(dir))).toEqual([]);

    recordPersonSend(thread, 'merge 7');
    expect(readMergeGrants(mergeGrantsPath(dir))).toMatchObject([{ chatId: thread.id, prs: [7] }]);
  });
});
