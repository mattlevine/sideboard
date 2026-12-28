import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expandCanonicalGitRequest } from '../git/agent-git-actions.js';
import { connectedOrchestratorTurnReminder } from '../agents/instructions.js';
import {
  createEmptyThread,
  readThread,
  updateThread,
  writeThread,
} from '../store/thread-store.js';
import { MAX_ORCHESTRATOR_ANCESTOR_HOPS } from './orchestrator-ancestor.js';
import { createQuotaFailoverChat } from './quota-failover.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import {
  formatAskUserNotifyMessage,
  formatNotifyOrchestratorPrompt,
  getOrchestratorPayload,
  notifyOrchestrator,
  resetNotifyOrchestratorForTests,
  resolveNotifyCallerThread,
  shouldNotifyOrchestrator,
  SIDEBOARD_THREAD_ID_ENV,
  waitingChildNext,
} from './notify-orchestrator.js';
import { stampNotifyBlock } from './agent-block.js';
import { buildFleet } from './fleet.js';
import { updateDefaultsSettings } from '../store/app-settings.js';

describe('notify_orchestrator', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-notify-orch-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    resetNotifyOrchestratorForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function orchParent() {
    const parent = createEmptyThread({
      title: 'San Carlos',
      sourceType: 'orchestration',
      sourceRef: 'Coordinate',
      branchName: 'global',
      worktreePath: join(dataDir, 'global'),
      repoPath: GLOBAL_WORKSPACE_ID,
      agent: 'claude',
    });
    writeThread(parent);
    mkdirSync(join(dataDir, 'wt'), { recursive: true });
    const child = createEmptyThread({
      title: 'Fix panel',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/limon',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent: 'cursor',
      parentThreadId: parent.id,
    });
    writeThread(child);
    return { parent, child };
  }

  it('queues blocked for the orchestration parent: it never interrupts (a wait takes it)', async () => {
    const { parent, child } = orchParent();
    const sends: Array<{ id: string; prompt: string; opts: { followUp: 'queue' | 'steer'; wake?: unknown[] } }> =
      [];
    const result = await notifyOrchestrator({
      child,
      reason: 'blocked',
      message: 'Waiting on VPN.',
      send: async (id, prompt, opts) => {
        sends.push({ id, prompt, opts });
      },
    });
    expect(result).toEqual({ ok: true, parentThreadId: parent.id });
    expect(sends).toHaveLength(1);
    expect(sends[0]!.id).toBe(parent.id);
    expect(sends[0]!.opts).toMatchObject({ followUp: 'queue', wake: [{ childId: child.id, kind: 'blocked', text: 'Waiting on VPN.' }] });
    expect(sends[0]!.prompt).not.toContain('stopped your previous turn');
    expect(sends[0]!.prompt).toContain('sideboard://chat/');
    expect(sends[0]!.prompt).toContain('is blocked');
    expect(sends[0]!.prompt).toContain('Waiting on VPN.');
    expect(sends[0]!.prompt).toContain('not a user command');
    expect(expandCanonicalGitRequest(sends[0]!.prompt)).toBe(sends[0]!.prompt);
  });

  it('a finished report wakes the parent and marks nothing blocked', async () => {
    const { parent, child } = orchParent();
    const urgency = () => buildFleet([readThread(parent.id)!, readThread(child.id)!])[0]!.rollup;
    for (const reason of [undefined, 'done'] as const) {
      const sends: Array<{ prompt: string; opts: { wake?: unknown[] } }> = [];
      const sent = stampNotifyBlock(child.id, reason, 'PR #1 merged.');
      expect(sent).toBe('report');
      expect(readThread(child.id)!.agentBlock ?? null).toBeNull();
      expect(urgency()).toMatchObject({ blocked: 0, idle: 1 });
      const result = await notifyOrchestrator({
        child,
        reason: sent,
        message: 'PR #1 merged.',
        send: async (_id, prompt, opts) => {
          sends.push({ prompt, opts });
        },
      });
      expect(result).toEqual({ ok: true, parentThreadId: parent.id });
      expect(sends[0]!.opts).toMatchObject({ wake: [{ childId: child.id, kind: 'report' }] });
      expect(sends[0]!.prompt).toContain('sent a report; nothing is marked blocked');
      expect(sends[0]!.prompt).not.toContain('is blocked');
    }
  });

  it('only a done report takes back the blocked one, and never a question', () => {
    const { child } = orchParent();
    const source = () => readThread(child.id)!.agentBlock?.source ?? null;
    stampNotifyBlock(child.id, 'blocked', 'Waiting on VPN.');
    expect(readThread(child.id)!.agentBlock).toMatchObject({ source: 'reported', explicit: true });
    stampNotifyBlock(child.id, undefined, 'Also: docs are stale.');
    expect(source()).toBe('reported');
    stampNotifyBlock(child.id, 'done', 'VPN is back; finished.');
    expect(source()).toBeNull();
    stampNotifyBlock(child.id, 'input-required', 'Which base branch?');
    stampNotifyBlock(child.id, 'done', 'Finished the rest.');
    expect(source()).toBe('ask_user');
  });

  it('dedupes input-required so ask_user plus an explicit call do not double-wake', async () => {
    const { child } = orchParent();
    const sends: string[] = [];
    const modes: string[] = [];
    const send = async (_id: string, prompt: string, opts: { followUp: 'queue' | 'steer' }) => {
      sends.push(prompt);
      modes.push(opts.followUp);
    };
    const first = await notifyOrchestrator({
      child,
      reason: 'input-required',
      message: 'Asked the user: Keep Fast?',
      send,
    });
    const second = await notifyOrchestrator({
      child,
      reason: 'input-required',
      message: 'Asked the user: Keep Fast?',
      send,
    });
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: true, deduped: true });
    expect(sends).toHaveLength(1);
    // input-required never stops the coordinator — it can only wait for the user.
    expect(modes).toEqual(['queue']);
    expect(sends[0]).not.toContain('continue that work');
  });

  it('walks a forked agent to the orchestration chat', async () => {
    const { parent, child } = orchParent();
    const grandchild = createEmptyThread({
      title: 'Fork',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/z',
      worktreePath: join(dataDir, 'g'),
      repoPath: join(dataDir, 'repo'),
      agent: 'cursor',
      parentThreadId: child.id,
    });
    writeThread(grandchild);
    const sends: string[] = [];
    const result = await notifyOrchestrator({
      child: grandchild,
      reason: 'blocked',
      message: 'Need a decision.',
      send: async (id) => {
        sends.push(id);
      },
    });
    expect(result).toEqual({ ok: true, parentThreadId: parent.id });
    expect(sends).toEqual([parent.id]);
  });

  function fork(title: string, parentThreadId: string) {
    const t = createEmptyThread({
      title,
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: `thread/${title}`,
      worktreePath: join(dataDir, title),
      repoPath: join(dataDir, 'repo'),
      agent: 'claude',
      parentThreadId,
    });
    writeThread(t);
    return t;
  }

  async function notify(child: ReturnType<typeof fork>) {
    const sends: Array<{ id: string; prompt: string }> = [];
    const result = await notifyOrchestrator({
      child,
      reason: 'blocked',
      message: 'Need a decision.',
      send: async (id, prompt) => {
        sends.push({ id, prompt });
      },
    });
    return { result, sends };
  }

  it('names the worktree parent a grandchild came through', async () => {
    const { parent, child } = orchParent();
    const layer = fork('layer', child.id);
    const { sends } = await notify(layer);
    expect(sends[0]!.id).toBe(parent.id);
    expect(sends[0]!.prompt).toContain(
      `child worktree [layer](sideboard://chat/${layer.id}) (via [Fix panel](sideboard://chat/${child.id})) is blocked`,
    );
  });

  it('walks through an archived worktree parent', async () => {
    const { parent, child } = orchParent();
    updateThread(child.id, { status: 'archived' });
    const { result } = await notify(fork('layer', child.id));
    expect(result).toEqual({ ok: true, parentThreadId: parent.id });
  });

  it('does not wake an archived orchestration ancestor', async () => {
    const { parent, child } = orchParent();
    updateThread(parent.id, { status: 'archived' });
    const { result, sends } = await notify(fork('layer', child.id));
    expect(sends).toEqual([]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/orchestration ancestor .* is archived/);
  });

  it('does not hang or wake on a parent-link cycle', async () => {
    const a = fork('a', 'b-id');
    const b = fork('b', a.id);
    // updateThread refuses a cycle now; write one directly (data from before the guard).
    writeThread({ ...readThread(a.id)!, parentThreadId: b.id });
    const { result, sends } = await notify(fork('c', a.id));
    expect(sends).toEqual([]);
    expect(result.ok).toBe(false);
  });

  describe('after a quota failover of the orchestrator', () => {
    beforeEach(() => {
      vi.stubEnv('SIDEBOARD_SECRET_VAULT', 'plain');
    });

    function failover() {
      const { parent, child } = orchParent();
      const next = createQuotaFailoverChat(readThread(parent.id)!, 'codex', 'usage limit');
      return { parent, child, next };
    }

    it('wakes the live continuation, from a child and from a grandchild', async () => {
      const { child, next } = failover();
      const direct = await notify(child);
      expect(direct.result).toEqual({ ok: true, parentThreadId: next.id });
      const grand = await notify(fork('layer', child.id));
      expect(grand.sends.map((s) => s.id)).toEqual([next.id]);
    });

    it('get_orchestrator and the turn reminder name the continuation', () => {
      const { parent, child, next } = failover();
      expect(readThread(parent.id)!.quotaContinuationIds).toEqual([next.id]);
      const payload = getOrchestratorPayload(child, readThread);
      expect(payload).toMatchObject({ connected: true, orchestrator: { id: next.id } });
      const reminder = connectedOrchestratorTurnReminder(readThread(child.id)!, readThread);
      expect(reminder).toContain(`sideboard://chat/${next.id}`);
      expect(reminder).toContain('notify_orchestrator wakes that chat');
    });
  });

  it('a 10-deep fork chain is connected and notifies', async () => {
    const { parent, child } = orchParent();
    let leaf = child;
    for (let i = 0; i < 9; i++) leaf = fork(`layer-${i}`, leaf.id);
    expect(getOrchestratorPayload(leaf, readThread)).toMatchObject({
      connected: true,
      orchestrator: { id: parent.id },
    });
    expect(connectedOrchestratorTurnReminder(leaf, readThread)).toContain(
      `sideboard://chat/${parent.id}`,
    );
    const { result } = await notify(leaf);
    expect(result).toEqual({ ok: true, parentThreadId: parent.id });
  });

  it('names an archived orchestrator but does not wake it', async () => {
    const { parent, child } = orchParent();
    updateThread(parent.id, { status: 'archived' });
    expect(getOrchestratorPayload(child, readThread)).toMatchObject({
      connected: true,
      orchestrator: { id: parent.id, status: 'archived' },
    });
    expect(connectedOrchestratorTurnReminder(readThread(child.id)!, readThread)).toMatch(
      /will not wake it/,
    );
  });

  it('reports a chain past the hop cap as too deep', async () => {
    const { child } = orchParent();
    let leaf = child;
    for (let i = 0; i < MAX_ORCHESTRATOR_ANCESTOR_HOPS; i++) leaf = fork(`deep-${i}`, leaf.id);
    const { result, sends } = await notify(leaf);
    expect(sends).toEqual([]);
    expect(result).toEqual({
      ok: false,
      error: `No orchestration chat found within ${MAX_ORCHESTRATOR_ANCESTOR_HOPS} parent links of this chat.`,
    });
  });

  it('skips a chat with no orchestration ancestor', async () => {
    const worktreeParent = createEmptyThread({
      title: 'Not orch',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/x',
      worktreePath: join(dataDir, 'p'),
      repoPath: join(dataDir, 'repo'),
      agent: 'claude',
    });
    writeThread(worktreeParent);
    const child = createEmptyThread({
      title: 'Kid',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/y',
      worktreePath: join(dataDir, 'c'),
      repoPath: join(dataDir, 'repo'),
      agent: 'claude',
      parentThreadId: worktreeParent.id,
    });
    expect(shouldNotifyOrchestrator({ child })).toBe(false);
    const result = await notifyOrchestrator({
      child,
      reason: 'blocked',
      message: 'hi',
      send: async () => {
        throw new Error('should not send');
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/No orchestration chat found among this chat's ancestors/);
    expect(shouldNotifyOrchestrator({ child: { ...child, parentThreadId: null } })).toBe(false);
  });

  it('resolves the caller from SIDEBOARD_THREAD_ID', () => {
    const { child } = orchParent();
    const found = resolveNotifyCallerThread({
      env: { [SIDEBOARD_THREAD_ID_ENV]: child.id },
      cwd: '/no/such/cwd',
    });
    expect(found.id).toBe(child.id);
  });

  it('formats ask_user questions without dumping options', () => {
    expect(
      formatAskUserNotifyMessage([
        { question: 'Keep Fast?' },
        { question: 'Use cookies or tokens?' },
      ]),
    ).toBe('Asked the user: Keep Fast?; Use cookies or tokens?');
  });

  it('formats input-required as a non-git prompt', () => {
    const prompt = formatNotifyOrchestratorPrompt({
      child: { id: 'abc', title: 'Fix panel' },
      reason: 'input-required',
      message: 'Asked the user: Keep Fast?',
    });
    expect(prompt).toContain('input-required');
    expect(prompt).toContain('[Fix panel](sideboard://chat/abc)');
    expect(expandCanonicalGitRequest(prompt)).toBe(prompt);
  });

  it("tells the orchestrator to answer a plain question only while Settings → Agents lets it", () => {
    const wake = () =>
      formatNotifyOrchestratorPrompt({ child: { id: 'abc', title: 'Fix panel' }, reason: 'input-required', message: 'Asked the user: Keep Fast?' });
    expect(waitingChildNext('today')).toBe('today');
    expect(wake()).toContain('Wait for the user in that chat. Do not send_to_chat a check-in.');
    updateDefaultsSettings({ orchestratorsAnswerAsks: true });
    try {
      expect(wake()).toContain('If it is a plain question, answer it with answer_ask; if it is marked forPerson, wait for the user in that chat.');
      expect(wake()).not.toContain('Wait for the user in that chat. Do not');
    } finally {
      updateDefaultsSettings({ orchestratorsAnswerAsks: false });
    }
  });
});
