import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { updateAdvancedSettings, updateDefaultsSettings, updateProjectProfileSettings } from '../store/app-settings.js';
import { removeWorkspace } from '../store/workspaces.js';
import { clearTurnLive, noteTurnLiveEvent } from '../store/turn-live.js';
import { createEmptyThread, updateThread, writeThread } from '../store/thread-store.js';

const createThread = vi.hoisted(() => vi.fn());
vi.mock('../threads/create.js', () => ({ createThread }));

import {
  archivePhoneChat,
  createPhoneChat,
  createPhoneProjectWorktree,
  createPhoneWorktreeAgent,
  encodePhoneControl,
  findPhoneChat,
  listPhoneHistory,
  listPhoneSidebar,
  openPhoneChat,
  phonePlanApproveText,
  phonePreviewText,
  takePhoneControl,
} from './phone-chats.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';

describe('phone orchestration chats', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-phone-chats-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('ignores ordinary prompts and rejects a broken control body', () => {
    expect(takePhoneControl('ship the fix')).toBeNull();
    expect(takePhoneControl(encodePhoneControl({ op: 'list' }))).toEqual({ op: 'list' });
    expect(takePhoneControl(encodePhoneControl({ op: 'history' }))).toEqual({ op: 'history' });
    expect(takePhoneControl(encodePhoneControl({ op: 'history', query: 'ajax', after: 'cursor' }))).toEqual({
      op: 'history',
      query: 'ajax',
      after: 'cursor',
    });
    expect(takePhoneControl(encodePhoneControl({ op: 'restore', chatId: 'chat-1' }))).toEqual({
      op: 'restore',
      chatId: 'chat-1',
    });
    expect(takePhoneControl(encodePhoneControl({ op: 'header', chatId: 'chat-1' }))).toEqual({
      op: 'header',
      chatId: 'chat-1',
    });
    expect(takePhoneControl(encodePhoneControl({ op: 'git', chatId: 'chat-1', action: 'commit-push' }))).toEqual({
      op: 'git',
      chatId: 'chat-1',
      action: 'commit-push',
    });
    expect(takePhoneControl('\u0000sb.phone\n{"op":"git","chatId":"chat-1","action":"rebase"}')).toBe('invalid');
    expect(
      takePhoneControl(encodePhoneControl({ op: 'pane', chatId: 'chat-1', pane: 'changes', scope: 'uncommitted' })),
    ).toEqual({ op: 'pane', chatId: 'chat-1', pane: 'changes', scope: 'uncommitted' });
    expect(
      takePhoneControl(encodePhoneControl({ op: 'open-file', chatId: 'chat-1', path: 'apps/mobile/App.tsx', startLine: 12 })),
    ).toEqual({ op: 'open-file', chatId: 'chat-1', path: 'apps/mobile/App.tsx', startLine: 12 });
    expect(
      takePhoneControl(encodePhoneControl({ op: 'open-file', chatId: 'chat-1', path: 'a.ts', view: 'diff' })),
    ).toEqual({ op: 'open-file', chatId: 'chat-1', path: 'a.ts', view: 'diff' });
    expect(
      takePhoneControl(
        encodePhoneControl({
          op: 'open-file',
          chatId: 'chat-1',
          path: 'a.ts',
          view: 'diff',
          scope: 'uncommitted',
          commitSha: 'abc1234',
        }),
      ),
    ).toEqual({ op: 'open-file', chatId: 'chat-1', path: 'a.ts', view: 'diff', scope: 'uncommitted' });
    expect(
      takePhoneControl(
        encodePhoneControl({
          op: 'open-file',
          chatId: 'chat-1',
          path: 'a.ts',
          view: 'diff',
          scope: 'commits',
          commitSha: 'abc1234',
        }),
      ),
    ).toEqual({
      op: 'open-file',
      chatId: 'chat-1',
      path: 'a.ts',
      view: 'diff',
      scope: 'commits',
      commitSha: 'abc1234',
    });
    expect(
      takePhoneControl(encodePhoneControl({ op: 'open-artifact', chatId: 'chat-1', title: 'Dashboard', hint: '<p>' })),
    ).toEqual({ op: 'open-artifact', chatId: 'chat-1', title: 'Dashboard', hint: '<p>' });
    expect(takePhoneControl(encodePhoneControl({ op: 'media', chatId: 'chat-1', path: 'shot.png' }))).toEqual({
      op: 'media',
      chatId: 'chat-1',
      path: 'shot.png',
    });
    expect(takePhoneControl(encodePhoneControl({ op: 'create', where: 'orchestration' }))).toEqual({
      op: 'create',
      where: 'orchestration',
    });
    expect(takePhoneControl('\u0000sb.phone\n{"op":"create"}')).toEqual({
      op: 'create',
      where: 'orchestration',
    });
    expect(
      takePhoneControl(encodePhoneControl({ op: 'create', where: 'worktree', chatId: 'chat-1' })),
    ).toEqual({ op: 'create', where: 'worktree', chatId: 'chat-1' });
    expect(
      takePhoneControl(encodePhoneControl({ op: 'create', where: 'project', repoPath: '/tmp/sideboard' })),
    ).toEqual({ op: 'create', where: 'project', repoPath: '/tmp/sideboard' });
    expect(takePhoneControl(encodePhoneControl({ op: 'create', where: 'project', repoPath: '/' }))).toBe(
      'invalid',
    );
    expect(takePhoneControl('\u0000sb.phone\n{')).toBe('invalid');
    expect(
      takePhoneControl(
        encodePhoneControl({
          op: 'prompt',
          chatId: 'chat-1',
          text: 'look',
          files: [{ name: 'shot.jpg', dataBase64: 'aGVsbG8=' }],
          planMode: true,
        }),
      ),
    ).toEqual({
      op: 'prompt',
      chatId: 'chat-1',
      text: 'look',
      files: [{ name: 'shot.jpg', dataBase64: 'aGVsbG8=' }],
      planMode: true,
    });
    expect(
      takePhoneControl(
        encodePhoneControl({
          op: 'create',
          where: 'project',
          repoPath: '/tmp/sideboard',
          sourceType: 'pr',
          sourceRef: '42',
          title: 'Fix the board',
        }),
      ),
    ).toMatchObject({
      op: 'create',
      where: 'project',
      repoPath: '/tmp/sideboard',
      sourceType: 'pr',
      sourceRef: '42',
      title: 'Fix the board',
    });
    expect(
      takePhoneControl(
        encodePhoneControl({
          op: 'create',
          where: 'project',
          repoPath: '/tmp/sideboard',
          sourceType: 'pr',
          sourceRef: '42',
          title: 'Fix the board',
          reuseExisting: true,
        }),
      ),
    ).toMatchObject({ sourceType: 'pr', sourceRef: '42', reuseExisting: true });
    expect(takePhoneControl(encodePhoneControl({ op: 'prompt', chatId: 'chat-1', text: '' }))).toBe(
      'invalid',
    );
    expect(
      takePhoneControl(
        encodePhoneControl({
          op: 'prompt',
          chatId: 'chat-1',
          text: '',
          refs: [{ path: 'apps/mobile/App.tsx', startLine: 10, endLine: 12, text: 'const n = 1' }],
        }),
      ),
    ).toMatchObject({
      op: 'prompt',
      text: '',
      refs: [{ path: 'apps/mobile/App.tsx', startLine: 10, endLine: 12, text: 'const n = 1' }],
    });
  });

  it('creates, lists, opens, and archives a global orchestration chat', () => {
    const created = createPhoneChat('claude');
    updateThread(created.chat.id, {
      messages: [
        { role: 'user', text: 'Phone\n\ncheck the board', ts: '2026-10-17T00:00:01.000Z' },
        { role: 'agent', text: 'Two agents are running.', ts: '2026-10-17T00:00:02.000Z' },
      ],
    });

    const listed = listPhoneSidebar();
    expect(listed.orchestration.map((chat) => chat.id)).toContain(created.chat.id);
    expect(listed.orchestration.find((chat) => chat.id === created.chat.id)).toMatchObject({
      preview: 'Two agents are running.',
      agent: 'claude',
    });

    const opened = openPhoneChat(created.chat.id);
    expect(opened?.messages).toEqual([
      { id: '2026-10-17T00:00:01.000Z', role: 'user', text: 'check the board' },
      { id: '2026-10-17T00:00:02.000Z', role: 'agent', text: 'Two agents are running.' },
    ]);

    updateThread(created.chat.id, { status: 'running' });
    noteTurnLiveEvent(created.chat.id, { type: 'stdout', data: 'Still writing the latest reply' });
    expect(openPhoneChat(created.chat.id)?.messages).toEqual([
      { id: '2026-10-17T00:00:01.000Z', role: 'user', text: 'check the board' },
      { id: '2026-10-17T00:00:02.000Z', role: 'agent', text: 'Two agents are running.' },
      { id: 'live', role: 'agent', text: 'Still writing the latest reply', streaming: true },
    ]);
    clearTurnLive(created.chat.id);
    expect(openPhoneChat(created.chat.id.slice(0, 8))?.chat.id).toBe(created.chat.id);

    expect(archivePhoneChat(created.chat.id)).toBe(true);
    expect(listPhoneSidebar().orchestration.some((chat) => chat.id === created.chat.id)).toBe(false);
    expect(openPhoneChat(created.chat.id)).toBeNull();
    expect(findPhoneChat(created.chat.id.slice(0, 8))?.id).toBe(created.chat.id);
    const history = listPhoneHistory();
    expect(history.chats.map((chat) => chat.id)).toEqual([created.chat.id]);
    expect(history.total).toBe(1);
    expect(history.next).toBeUndefined();
    expect(history.chats[0]).toMatchObject({ where: 'Orchestration', agent: 'claude', title: created.chat.title });
  });

  it('sends why a failed chat stopped, and only while it is failed', () => {
    const thread = createEmptyThread({
      title: 'relay',
      sourceType: 'branch',
      sourceRef: 'relay',
      branchName: 'thread/relay',
      worktreePath: '/tmp/sideboard-relay',
      repoPath: '/tmp/sideboard',
      agent: 'claude',
    });
    writeThread(thread);
    updateThread(thread.id, { status: 'error', lastError: 'Worktree missing on disk' });
    expect(openPhoneChat(thread.id)?.chat.lastError).toBe('Worktree missing on disk');
    updateThread(thread.id, { status: 'idle' });
    expect(openPhoneChat(thread.id)?.chat.lastError).toBeUndefined();
  });

  it('lists project worktrees beside orchestration', () => {
    const thread = createEmptyThread({
      title: 'ajax',
      sourceType: 'branch',
      sourceRef: 'ajax',
      branchName: 'thread/ajax',
      worktreePath: '/tmp/sideboard-ajax',
      repoPath: '/tmp/sideboard',
      agent: 'claude',
    });
    writeThread(thread);
    const sidebar = listPhoneSidebar();
    expect(sidebar.projects.map((project) => project.name)).toContain('sideboard');
    const project = sidebar.projects.find((row) => row.path === '/tmp/sideboard');
    expect(project?.worktrees[0]?.chats.map((chat) => chat.id)).toEqual([thread.id]);
    expect(project?.worktrees[0]?.chats[0]?.agent).toBe('claude');
    updateThread(thread.id, {
      agentBlock: { reason: 'Allow the edit?', source: 'permission', at: '2026-10-17T00:00:00.000Z' },
    });
    expect(
      listPhoneSidebar().projects.find((row) => row.path === '/tmp/sideboard')?.worktrees[0]?.chats[0],
    ).toMatchObject({ needsYou: true, blockedReason: 'Allow the edit?' });
    updateThread(thread.id, {
      status: 'running',
      agentBlock: {
        reason: 'Asked the user: Which API?',
        source: 'ask_user',
        at: '2026-10-17T00:00:01.000Z',
      },
    });
    expect(
      listPhoneSidebar().projects.find((row) => row.path === '/tmp/sideboard')?.worktrees[0]?.chats[0]
        ?.needsYou,
    ).toBeUndefined();
    updateThread(thread.id, { status: 'idle' });
    expect(
      listPhoneSidebar().projects.find((row) => row.path === '/tmp/sideboard')?.worktrees[0]?.chats[0],
    ).toMatchObject({ needsYou: true, blockedReason: 'Asked the user: Which API?' });
    updateThread(thread.id, { tags: ['phone-sync'] });
    expect(listPhoneSidebar().projects.find((row) => row.path === '/tmp/sideboard')?.worktrees[0]?.tags).toEqual([
      'phone-sync',
    ]);
    updateThread(thread.id, { issueBlockedBy: ['ENG-88', 'eng-88', ' ENG-91 '] });
    expect(
      listPhoneSidebar().projects.find((row) => row.path === '/tmp/sideboard')?.worktrees[0]?.blockedBy,
    ).toEqual(['ENG-88', 'ENG-91']);
    updateThread(thread.id, { issueBlockedBy: [] });
    expect(
      listPhoneSidebar().projects.find((row) => row.path === '/tmp/sideboard')?.worktrees[0]?.blockedBy,
    ).toBeUndefined();
    expect(openPhoneChat(thread.id)?.chat.id).toBe(thread.id);
    expect(archivePhoneChat(thread.id)).toBe(true);
    expect(listPhoneHistory().chats[0]).toMatchObject({
      id: thread.id,
      where: 'sideboard',
      agent: 'claude',
      workspace: 'sideboard-ajax',
    });
    expect(listPhoneSidebar().projects.some((row) => row.path === '/tmp/sideboard')).toBe(false);
  });

  it('keeps the workspace name when a review agent is titled Review', () => {
    const thread = createEmptyThread({
      title: 'Review',
      userSetTitle: true,
      sourceType: 'pr',
      sourceRef: '12',
      branchName: 'ajax',
      worktreePath: '/tmp/sideboard-ajax',
      repoPath: '/tmp/sideboard',
      agent: 'claude',
      prTitle: 'Show the workspace on phone reviews',
      prUrl: 'https://github.com/acme/app/pull/12',
    });
    writeThread(thread);
    const worktree = listPhoneSidebar().projects.find((row) => row.path === '/tmp/sideboard')?.worktrees[0];
    // A PR workspace keeps its number in the name (#591 review).
    expect(worktree?.label).toBe('#12 Show the workspace on phone reviews');
    expect(worktree?.chats[0]).toMatchObject({ title: 'Review', agent: 'claude' });
    expect(openPhoneChat(thread.id)?.place).toMatchObject({
      kind: 'project',
      worktree: '#12 Show the workspace on phone reviews',
    });
  });

  it('sends one pull request label: CI failing, Review, Draft', () => {
    updateProjectProfileSettings('/tmp/sideboard', { reviewLabel: 'eng-review' });
    const mine = createEmptyThread({
      title: 'mine',
      sourceType: 'branch',
      sourceRef: 'mine',
      branchName: 'thread/mine',
      worktreePath: '/tmp/sideboard-mine',
      repoPath: '/tmp/sideboard',
      agent: 'claude',
      prUrl: 'https://github.com/acme/app/pull/4',
      prState: 'OPEN',
      prAuthorLogin: 'matt',
      prLabels: ['eng-review'],
      prMergeable: 'CONFLICTING',
      prChecksFailed: true,
    });
    const theirs = createEmptyThread({
      title: 'theirs',
      sourceType: 'pr',
      sourceRef: '5',
      branchName: 'thread/theirs',
      worktreePath: '/tmp/sideboard-theirs',
      repoPath: '/tmp/sideboard',
      agent: 'claude',
      prUrl: 'https://github.com/acme/app/pull/5',
      prState: 'OPEN',
      prAuthorLogin: 'sam',
      prReviewerLogins: ['matt'],
    });
    // Sam's PR that asked only Lee: not Matt's to review.
    const lees = createEmptyThread({ ...theirs, title: 'lees', sourceRef: '7', branchName: 'thread/lees', worktreePath: '/tmp/sideboard-lees', prUrl: 'https://github.com/acme/app/pull/7', prReviewerLogins: ['lee'] });
    const draft = createEmptyThread({
      title: 'draft',
      sourceType: 'branch',
      sourceRef: 'draft',
      branchName: 'thread/draft',
      worktreePath: '/tmp/sideboard-draft',
      repoPath: '/tmp/sideboard',
      agent: 'claude',
      prUrl: 'https://github.com/acme/app/pull/6',
      prState: 'OPEN',
      prIsDraft: true,
      prAuthorLogin: 'matt',
    });
    writeThread(mine);
    writeThread(theirs);
    writeThread(lees);
    writeThread(draft);

    const labeled = listPhoneSidebar('matt').projects.find((row) => row.path === '/tmp/sideboard');
    const badge = (id: string) =>
      labeled?.worktrees.find((worktree) => worktree.chats.some((chat) => chat.id === id))?.badge;
    // CI failing outranks Pending; the conflicts go in the title, not a dot.
    expect(badge(mine.id)).toEqual({
      id: 'ci_failing',
      label: 'CI failing',
      title: 'CI is failing · also merge conflicts',
    });
    expect(badge(theirs.id)).toEqual({
      id: 'review',
      label: 'Review',
      title: 'Your review is requested',
    });
    expect(badge(lees.id)?.id).toBe('open');
    expect(badge(draft.id)).toEqual({ id: 'draft', label: 'Draft', title: 'Draft pull request' });
    const mineChat = labeled?.worktrees.flatMap((worktree) => worktree.chats).find((chat) => chat.id === mine.id);
    expect(mineChat).toMatchObject({
      prUrl: 'https://github.com/acme/app/pull/4',
      prNumber: '4',
      prStatus: 'CI failing',
    });
    const unlabeled = listPhoneSidebar().projects.find((row) => row.path === '/tmp/sideboard');
    const quiet = (id: string) =>
      unlabeled?.worktrees.find((worktree) => worktree.chats.some((chat) => chat.id === id))?.badge;
    // Without the viewer's login there is no Pending or Review; labels that do not say whose stay.
    expect(quiet(mine.id)?.id).toBe('ci_failing');
    expect(quiet(theirs.id)?.id).toBe('open');
    expect(quiet(draft.id)?.id).toBe('draft');
  });

  it('adds an agent onto an existing project worktree', () => {
    const thread = createEmptyThread({
      title: 'ajax',
      sourceType: 'branch',
      sourceRef: 'ajax',
      branchName: 'thread/ajax',
      worktreePath: '/tmp/sideboard-ajax',
      repoPath: '/tmp/sideboard',
      agent: 'claude',
    });
    writeThread(thread);
    const created = createPhoneWorktreeAgent(thread.id);
    expect(created.place).toEqual({
      kind: 'project',
      repoPath: '/tmp/sideboard',
      worktree: 'Ajax',
    });
    const project = listPhoneSidebar().projects.find((row) => row.path === '/tmp/sideboard');
    expect(project?.worktrees).toHaveLength(1);
    expect(project?.worktrees[0]?.chats.map((chat) => chat.id).sort()).toEqual(
      [thread.id, created.chat.id].sort(),
    );
    expect(created.chat.id).not.toBe(thread.id);
  });

  it('creates a worktree agent in a registered project', async () => {
    writeFileSync(
      join(dataDir, 'workspaces.json'),
      JSON.stringify([{ path: '/tmp/sideboard', name: 'sideboard', addedAt: new Date().toISOString() }]),
    );
    createThread.mockImplementation(async (input: { repoPath: string; agent: 'claude' }) => {
      const thread = createEmptyThread({
        title: 'monaco',
        sourceType: 'branch',
        sourceRef: 'main',
        branchName: 'thread/monaco',
        worktreePath: '/tmp/sideboard-monaco',
        repoPath: input.repoPath,
        agent: input.agent,
      });
      writeThread(thread);
      return thread;
    });
    const created = await createPhoneProjectWorktree('/tmp/sideboard');
    expect(createThread).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: 'branch',
        sourceRef: 'default',
        repoPath: '/tmp/sideboard',
        reuseExisting: false,
      }),
    );
    expect(created.place?.kind).toBe('project');
    const project = listPhoneSidebar().projects.find((row) => row.path === '/tmp/sideboard');
    expect(project?.worktrees[0]?.chats.map((chat) => chat.id)).toEqual([created.chat.id]);
    await createPhoneProjectWorktree({
      repoPath: '/tmp/sideboard',
      sourceType: 'pr',
      sourceRef: '42',
      title: 'Fix the board',
      reuseExisting: true,
    });
    expect(createThread).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sourceType: 'pr',
        sourceRef: '42',
        reuseExisting: true,
      }),
    );
  });

  it('uses the account orchestration and worktree agent defaults', async () => {
    updateDefaultsSettings({
      agent: 'codex',
      model: 'gpt-5',
      effort: 'low',
      orchestrator: { agent: 'cursor', model: 'default', effort: 'high' },
    });
    const sidebar = listPhoneSidebar();
    expect(sidebar.defaults?.worktree).toMatchObject({
      agent: 'codex',
      model: 'gpt-5',
      effort: 'low',
    });
    expect(sidebar.defaults?.orchestration).toMatchObject({
      agent: 'cursor',
      model: 'default',
      effort: 'high',
    });
    expect(sidebar.defaults?.followUp).toBe('steer');
    updateAdvancedSettings({ followUpBehavior: 'queue' });
    expect(listPhoneSidebar().defaults?.followUp).toBe('queue');
    expect(createPhoneChat().chat.agent).toBe('cursor');

    writeFileSync(
      join(dataDir, 'workspaces.json'),
      JSON.stringify([{ path: '/tmp/sideboard', name: 'sideboard', addedAt: new Date().toISOString() }]),
    );
    createThread.mockImplementation(async (input: { repoPath: string; agent: string }) => {
      const thread = createEmptyThread({
        title: 'monaco',
        sourceType: 'branch',
        sourceRef: 'main',
        branchName: 'thread/monaco',
        worktreePath: '/tmp/sideboard-monaco',
        repoPath: input.repoPath,
        agent: input.agent as 'codex',
      });
      writeThread(thread);
      return thread;
    });
    await createPhoneProjectWorktree('/tmp/sideboard');
    expect(createThread).toHaveBeenCalledWith(expect.objectContaining({ agent: 'codex' }));
  });

  it('hides a removed project until it is registered again', () => {
    const thread = createEmptyThread({
      title: 'ajax',
      sourceType: 'branch',
      sourceRef: 'ajax',
      branchName: 'thread/ajax',
      worktreePath: '/tmp/sideboard-ajax',
      repoPath: '/tmp/sideboard',
      agent: 'claude',
    });
    writeThread(thread);
    removeWorkspace('/tmp/sideboard');
    expect(listPhoneSidebar().projects.some((row) => row.path === '/tmp/sideboard')).toBe(false);
  });

  it('lists an errored orchestrator in Needs you and marks orchestrator rows', () => {
    const thread = createEmptyThread({
      title: 'Release',
      sourceType: 'orchestration',
      sourceRef: 'Cut v0.2',
      branchName: 'global',
      worktreePath: join(dataDir, 'global'),
      repoPath: GLOBAL_WORKSPACE_ID,
      agent: 'claude',
    });
    writeThread(thread);
    const row = () => listPhoneSidebar().orchestration.find((chat) => chat.id === thread.id);
    expect(row()).toMatchObject({ orchestrator: true });
    expect(row()?.needsYou).toBeUndefined();
    updateThread(thread.id, { status: 'error', lastError: 'codex exited 1' });
    expect(row()).toMatchObject({ needsYou: true, blockedReason: 'codex exited 1', orchestrator: true });
  });

  it('carries the latest turn screenshot path on a Needs you row only', () => {
    const wt = join(dataDir, 'wt');
    const thread = createEmptyThread({
      title: 'shot',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/shot',
      worktreePath: wt,
      repoPath: GLOBAL_WORKSPACE_ID,
      agent: 'claude',
    });
    writeThread(thread);
    const row = () => listPhoneSidebar().orchestration.find((chat) => chat.id === thread.id);
    updateThread(thread.id, {
      messages: [
        { role: 'user', text: 'go', ts: '2026-10-17T00:00:00.000Z' },
        {
          role: 'agent',
          text: 'Which layout?',
          ts: '2026-10-17T00:00:01.000Z',
          parts: [{ type: 'tool', id: 't1', name: 'Read', filePath: `${wt}/.context/cli/a.png`, status: 'done' } as never],
        },
      ],
    });
    expect(row()?.turnImage).toBeUndefined();
    updateThread(thread.id, {
      agentBlock: {
        reason: 'Asked the user: Which layout?',
        source: 'ask_user',
        at: '2026-10-17T00:00:02.000Z',
        onScreen: true,
        questions: [{ question: 'Which layout?', options: [{ label: 'A' }, { label: 'B' }] }],
      },
    });
    expect(row()).toMatchObject({ needsYou: true, turnImage: '.context/cli/a.png' });
  });

  it('puts ask, permission, and plan answers on the list without opening the chat', () => {
    const thread = createEmptyThread({
      title: 'needs-you',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/needs-you',
      worktreePath: join(dataDir, 'wt'),
      repoPath: GLOBAL_WORKSPACE_ID,
      agent: 'claude',
    });
    writeThread(thread);
    const row = () => listPhoneSidebar().orchestration.find((chat) => chat.id === thread.id);

    updateThread(thread.id, {
      agentBlock: {
        reason: 'Asked the user: Which API?',
        source: 'ask_user',
        at: '2026-10-17T00:00:02.000Z',
        onScreen: true,
        questions: [
          {
            question: 'Which API should this use?',
            header: 'API',
            options: [
              { label: 'REST', description: 'JSON over HTTP' },
              { label: 'GraphQL' },
            ],
          },
        ],
      },
    });
    expect(row()).toMatchObject({
      needsYou: true,
      blockedReason: 'Asked the user: Which API?',
      ask: {
        questions: [
          {
            question: 'Which API should this use?',
            header: 'API',
            options: [
              { label: 'REST', description: 'JSON over HTTP' },
              { label: 'GraphQL' },
            ],
          },
        ],
      },
    });
    expect(row()?.permission).toBeUndefined();
    expect(row()?.plan).toBeUndefined();

    updateThread(thread.id, {
      messages: [{ role: 'user', text: 'REST', ts: '2026-10-17T00:00:03.000Z' }],
    });
    expect(row()?.needsYou).toBeUndefined();
    expect(row()?.ask).toBeUndefined();

    updateThread(thread.id, {
      messages: [],
      agentBlock: {
        reason: 'Allow Edit on skill.md?',
        source: 'permission',
        at: '2026-10-17T00:00:04.000Z',
        permission: {
          id: 'p1',
          title: 'Allow Edit on skill.md?',
          detail: 'Outside the worktree',
          path: '/tmp/skill.md',
          allowSession: true,
          sessionLabel: 'Allow edits here',
          defaultToNo: true,
        },
      },
    });
    expect(row()?.ask).toBeUndefined();
    expect(row()?.permission).toEqual({
      id: 'p1',
      title: 'Allow Edit on skill.md?',
      detail: 'Outside the worktree',
      path: '/tmp/skill.md',
      allowSession: true,
      sessionLabel: 'Allow edits here',
      defaultToNo: true,
    });

    updateThread(thread.id, {
      agentBlock: {
        reason: 'Waiting for plan approval: Ship it',
        source: 'plan',
        at: '2026-10-17T00:00:05.000Z',
      },
    });
    expect(row()).toMatchObject({
      needsYou: true,
      blockedReason: 'Waiting for plan approval: Ship it',
      plan: { text: phonePlanApproveText() },
    });
    expect(phonePlanApproveText()).toBe('Implement the plan in .context/attachments/plan.md.');
    expect(row()?.permission).toBeUndefined();

    updateThread(thread.id, {
      agentBlock: {
        reason: 'CI is red',
        source: 'reported',
        at: '2026-10-17T00:00:06.000Z',
      },
    });
    // reported = notify_orchestrator → coordinator, not human Needs you
    expect(row()?.needsYou).toBeUndefined();
    expect(row()?.blockedReason).toBeUndefined();
    expect(row()?.ask).toBeUndefined();
    expect(row()?.permission).toBeUndefined();
    expect(row()?.plan).toBeUndefined();
  });

  it('puts an artifact or schema decision on the list without opening the chat', () => {
    const thread = createEmptyThread({
      title: 'decide',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/decide',
      worktreePath: join(dataDir, 'wt'),
      repoPath: GLOBAL_WORKSPACE_ID,
      agent: 'claude',
    });
    writeThread(thread);
    const row = () => listPhoneSidebar().orchestration.find((chat) => chat.id === thread.id);

    updateThread(thread.id, {
      agentBlock: {
        reason: 'Acknowledge "Notes"',
        source: 'decision',
        at: '2026-10-17T00:00:07.000Z',
        decision: {
          kind: 'artifact',
          id: 'notes',
          title: 'Notes',
          summary: 'Ship the notes.',
        },
      },
    });
    expect(row()).toMatchObject({
      needsYou: true,
      blockedReason: 'Acknowledge "Notes"',
      decision: {
        kind: 'artifact',
        id: 'notes',
        title: 'Notes',
        summary: 'Ship the notes.',
        text: 'Acknowledged the artifact "Notes".',
      },
    });
    expect(row()?.ask).toBeUndefined();
    expect(row()?.plan).toBeUndefined();
    expect(row()?.permission).toBeUndefined();

    updateThread(thread.id, {
      agentBlock: {
        reason: 'Complete "Publish post"',
        source: 'decision',
        at: '2026-10-17T00:00:08.000Z',
        decision: {
          kind: 'schema',
          id: 'post',
          title: 'Publish post',
          fields: [
            { name: 'title', label: 'Title', type: 'string', required: true, value: 'Hello' },
          ],
        },
      },
    });
    expect(row()?.decision).toEqual({
      kind: 'schema',
      id: 'post',
      title: 'Publish post',
      text: 'The schema form "Publish post" reached Needs you without its fields, so nothing was filled in. Ask for the values in chat.',
      fields: [{ name: 'title', label: 'Title', type: 'string', required: true, value: 'Hello' }],
    });
  });
});

describe('phonePreviewText', () => {
  it('reads as prose, without markdown marks', () => {
    expect(phonePreviewText('Two need you: the **empty-state** question and `SidebarViewMenu`.')).toBe(
      'Two need you: the empty-state question and SidebarViewMenu.',
    );
    expect(phonePreviewText('- [PR #12](https://x/12) is ready\n## Next')).toBe('PR #12 is ready Next');
    expect(phonePreviewText('Done.\n\n```sb-artifact\nSidebar mock\nabc\n```')).toBe('Done. Sidebar mock');
    expect(phonePreviewText('snake_case_name stays')).toBe('snake_case_name stays');
  });
});
