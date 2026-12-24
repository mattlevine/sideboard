import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listNeedsYouChats } from '../board/home-board.js';
import { Orchestrator } from '../orchestrator/orchestrator.js';
import { handleRemoteInbound } from '../remote/listen.js';
import { phoneBoardKey } from '../remote/phone-board-sync.js';
import { createAttentionTracker } from '../remote/phone-push-watch.js';
import { encodePhoneControl, listPhoneSidebar } from '../remote/phone-chats.js';
import { phoneProofReply } from '../remote/phone-proof.js';
import { recordPersonGitButton, recordPersonSend } from '../store/person-send.js';
import { createEmptyThread, listThreads, readThread, updateThread, writeThread } from '../store/thread-store.js';
import { takePersonSend } from '../store/person-turn.js';
import type { CompletionCheck } from '../types/completion-check.js';
import type { Thread } from '../types/thread.js';
import { correctionState } from './completion-check.js';
import { answerCompletionLimit, readCheckoutCheck, writeCheck } from './completion-check-store.js';
import { answerDoneWhen } from './done-when-answer.js';

const PR = 'https://github.com/acme/app/pull/7';
const ASK = 'Done-when: 2 things are still missing. Send back to fix, or accept as is?';

/** ROADMAP Now 4: a verdict left to the person reaches them, once, until they reply or the PR ends. */
describe('an unmet Done-when left to the person', () => {
  let dir: string;
  let worker: Thread;
  let review: Thread;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sb-done-when-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dir);
    const make = (title: string) => {
      const thread = createEmptyThread({
        title,
        sourceType: 'branch',
        sourceRef: title,
        branchName: 'feature',
        worktreePath: join(dir, 'wt'),
        repoPath: '/tmp/sideboard',
        agent: 'claude',
      });
      writeThread(thread);
      return updateThread(thread.id, { prUrl: PR, prState: 'OPEN' });
    };
    worker = make('worker');
    review = make('Review');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const verdict = (over: Partial<CompletionCheck> = {}): CompletionCheck => ({
    prUrl: PR,
    workerThreadId: worker.id,
    status: 'limit',
    misses: ['No test covers the retry limit.', 'The doc is unchanged.'],
    attempts: 3,
    sendBacks: 2,
    sendBackLimit: 2,
    criteria: 'done-when',
    at: '2026-12-23T10:00:00.000Z',
    ...over,
  });
  const write = (over: Partial<CompletionCheck> = {}) => writeCheck(join(dir, 'wt'), worker.id, verdict(over));
  const rows = () => listNeedsYouChats(listThreads());
  const phoneRow = () =>
    listPhoneSidebar()
      .projects.flatMap((p) => p.worktrees.flatMap((w) => w.chats))
      .find((chat) => chat.id === worker.id);

  it('is one Needs you row on the worker, on desktop and phone, asking what to do', () => {
    write();
    expect(rows().map((r) => [r.thread.id, r.attention, r.source, r.reason])).toEqual([
      [worker.id, 'needs_input', 'done_when', ASK],
    ]);
    expect(phoneRow()).toMatchObject({
      attention: 'needs_input',
      needsYou: true,
      proof: true,
      blockedReason: ASK,
      doneWhen: { at: '2026-12-23T10:00:00.000Z', misses: ['No test covers the retry limit.', 'The doc is unchanged.'] },
    });
  });

  it('stays while a turn that is not the person’s runs on the worker', () => {
    write();
    updateThread(worker.id, { status: 'running' });
    expect(rows()).toHaveLength(1);
  });

  it.each(['checking', 'sent_back', 'met', 'error'] as const)('%s is not a Needs you row', (status) => {
    write({ status });
    expect(rows()).toEqual([]);
    expect(phoneRow()?.needsYou).toBeUndefined();
  });

  it.each(['MERGED', 'CLOSED'])('clears when the PR is %s', (prState) => {
    write();
    updateThread(worker.id, { prState });
    expect(rows()).toEqual([]);
  });

  it('clears when the person sends the worker a turn, and stays on Proof', async () => {
    write();
    recordPersonSend(readThread(review.id), 'Look at the diff');
    expect(rows()).toHaveLength(1); // a sibling chat’s turn is not an answer
    recordPersonSend(readThread(worker.id), 'Sent back from the phone', 'phone');
    expect(rows()).toEqual([]);
    expect(readCheckoutCheck(join(dir, 'wt'), PR)?.answeredAt).toBeTruthy();
    const reply = await phoneProofReply(readThread(worker.id), worker.id);
    expect(reply.check).toMatchObject({ status: 'limit', sendBack: false, note: 'Sent back 2 of 2. You replied.' });
  });

  it('a retry of an earlier phone prompt does not answer a newer verdict', async () => {
    const send = vi.spyOn(Orchestrator.prototype, 'send').mockImplementation(async (id) => readThread(String(id))!);
    vi.spyOn(Orchestrator.prototype, 'waitForTurn').mockImplementation(async (id) => readThread(String(id))!);
    vi.spyOn(Orchestrator.prototype, 'getTurnResult').mockReturnValue(null as never);
    const acks: string[] = [];
    const prompt = (sendId: string) =>
      handleRemoteInbound(encodePhoneControl({ op: 'prompt', chatId: worker.id, text: 'Fix it', sendId }), {
        deviceId: 'phone-retry',
        onOutbound: (msg) => {
          if (msg.type === 'assistant' && msg.text?.includes('"op":"received"')) acks.push(sendId);
        },
      });

    prompt('retry-1');
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    write(); // the check gives up after that turn; the phone lost the ack and sends it again
    prompt('retry-1');
    expect(acks).toEqual(['retry-1', 'retry-1']);
    expect(rows()).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);

    prompt('retry-2');
    expect(rows()).toEqual([]);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  });

  it.each([
    ['merged', { prState: 'MERGED' }],
    ['closed', { prState: 'CLOSED' }],
    ['replaced by another pull request', { prUrl: 'https://github.com/acme/app/pull/8' }],
  ])('offers no Send back once the PR is %s', async (_name, patch) => {
    write();
    updateThread(worker.id, patch);
    expect((await phoneProofReply(readThread(worker.id), worker.id)).check).toMatchObject({ status: 'limit', sendBack: false });
  });

  it('pushes the phone list when only the Proof flag changes', () => {
    write();
    const row = phoneRow()!;
    const key = (chat: typeof row) => phoneBoardKey({ orchestration: [chat], projects: [] });
    expect(key({ ...row, proof: undefined })).not.toBe(key(row));
  });

  it('clears when the person presses a git button on the worker', () => {
    write();
    recordPersonGitButton(readThread(worker.id), 'commit-push');
    expect(rows()).toEqual([]);
  });

  it('answering does nothing before the limit', () => {
    write({ status: 'sent_back' });
    answerCompletionLimit(worker.id);
    expect(readThread(worker.id)?.completionCheck?.answeredAt).toBeUndefined();
  });

  it('sends the phone the verdict, with Send back only on the worker', async () => {
    write();
    const reply = await phoneProofReply(readThread(worker.id), worker.id);
    expect(reply.check).toEqual({
      status: 'limit',
      title: 'Done-when not met',
      tone: 'err',
      note: 'Sent back 2 of 2. Left for you.',
      misses: ['No test covers the retry limit.', 'The doc is unchanged.'],
      meta: '3 checks',
      at: '2026-12-23T10:00:00.000Z',
      sendBack: true,
    });
    expect((await phoneProofReply(readThread(review.id), review.id)).check?.sendBack).toBe(false);
  });

  const phoneAnswer = (choice: 'send-back' | 'accept', at = '2026-12-23T10:00:00.000Z') => {
    const replies: string[] = [];
    handleRemoteInbound(encodePhoneControl({ op: 'done-when', chatId: worker.id, choice, at }), {
      deviceId: 'phone-done-when',
      onOutbound: (msg) => {
        if (msg.type === 'assistant' && msg.text) replies.push(msg.text);
      },
    });
    return replies;
  };
  /** Whether each mocked send ran as the person's (`asPerson`), which is what skips the turn cap. */
  let asThePerson: boolean[] = [];
  const queued = () => {
    asThePerson = [];
    return vi.spyOn(Orchestrator.prototype, 'send').mockImplementation(async (id) => {
      asThePerson.push(takePersonSend());
      return readThread(String(id))!;
    });
  };

  it.each(['desktop', 'phone'])('Accept as is (%s) clears the row and starts no turn', async (from) => {
    const send = queued();
    write();
    if (from === 'desktop') await answerDoneWhen({ chatId: worker.id, choice: 'accept' }, send as never);
    else {
      const replies = phoneAnswer('accept');
      await vi.waitFor(() => expect(replies.some((r) => r.includes('"op":"sidebar"'))).toBe(true));
    }
    expect(send).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
    expect(phoneRow()?.needsYou).toBeUndefined();
    expect(readCheckoutCheck(join(dir, 'wt'), PR)).toMatchObject({ status: 'limit', answer: 'accepted' });
    const reply = await phoneProofReply(readThread(worker.id), worker.id);
    expect(reply.check).toMatchObject({ sendBack: false, note: 'Sent back 2 of 2. You accepted it as is.' });
  });

  it('Send back to fix queues the misses once and checks the PR again when that turn ends', async () => {
    const send = queued();
    write();
    phoneAnswer('send-back');
    phoneAnswer('send-back'); // a second tap
    await vi.waitFor(() => expect(readCheckoutCheck(join(dir, 'wt'), PR)?.status).toBe('sent_back'));
    expect(send).toHaveBeenCalledTimes(1);
    const [id, prompt, opts] = send.mock.calls[0]!;
    expect(id).toBe(worker.id);
    expect(prompt).toContain('- No test covers the retry limit.\n- The doc is unchanged.');
    expect(opts).toEqual({ followUp: 'queue', attachments: [] });
    expect(rows()).toEqual([]);
    // The person pressed it, so the turn waits for no slot.
    expect(asThePerson).toEqual([true]);
    const check = readCheckoutCheck(join(dir, 'wt'), PR)!;
    expect(check).toMatchObject({ answer: 'sent_back', sendBacks: 2 });
    // The same tracking as an automatic send-back: its turn is what re-checks.
    const ran = { id: worker.id, queue: [], messages: [{ role: 'user' as const, text: String(prompt), ts: check.sentAt! }] };
    expect(correctionState(ran, check)).toBe('answered');
    expect((await phoneProofReply(readThread(worker.id), worker.id)).check?.note).toBe(
      'You sent it back. Checked again when that turn ends.',
    );
  });

  it('keeps the row when the send-back cannot be queued', async () => {
    write();
    await expect(
      answerDoneWhen({ chatId: worker.id, choice: 'send-back' }, async () => Promise.reject(new Error('no agent'))),
    ).rejects.toThrow('no agent');
    expect(rows()).toHaveLength(1);
  });

  it('refuses an answer to a verdict older than the one on screen', async () => {
    const send = queued();
    write();
    await expect(answerDoneWhen({ chatId: worker.id, choice: 'accept', at: '2026-12-22T00:00:00.000Z' }, send as never)).rejects.toThrow(
      'newer result',
    );
    expect(rows()).toHaveLength(1);
  });

  it('notifies once, even after a later question and a failure come and go', () => {
    const tracker = createAttentionTracker();
    write({ status: 'checking' });
    expect(tracker.flush(null)).toEqual([]);
    write();
    expect(tracker.flush(null)).toEqual([{ chatId: worker.id, kind: 'needs_input' }]);
    expect(tracker.flush(null)).toEqual([]);

    // Another agent’s turn asks a question, then fails: each is its own news, the verdict is not repeated.
    const at = new Date().toISOString();
    updateThread(worker.id, { agentBlock: { source: 'plan', reason: 'Plan is ready', at } });
    expect(tracker.flush(null)).toEqual([{ chatId: worker.id, kind: 'needs_input' }]);
    updateThread(worker.id, { agentBlock: null, status: 'error', lastError: 'boom' });
    expect(tracker.flush(null)).toEqual([{ chatId: worker.id, kind: 'failed' }]);
    updateThread(worker.id, { status: 'idle', lastError: null });
    expect(tracker.flush(null)).toEqual([]);
  });

  it('does not notify again for a verdict already showing when the watch starts', () => {
    write();
    const tracker = createAttentionTracker();
    expect(tracker.flush(null)).toEqual([]);
  });

  it('outranks a finished note from the same batch', () => {
    const tracker = createAttentionTracker();
    write();
    expect(tracker.flush({ type: 'turn_finished', threadId: worker.id, exitCode: 0 })).toEqual([
      { chatId: worker.id, kind: 'needs_input' },
    ]);
  });

  it('notifies beside a failing CI alert in the same batch, and once', () => {
    const tracker = createAttentionTracker();
    write();
    updateThread(worker.id, { prChecksFailed: true, prHeadSha: 'abc' });
    updateThread(review.id, { prChecksFailed: true, prHeadSha: 'abc' });
    expect(tracker.flush(null)).toEqual([
      { chatId: worker.id, kind: 'failed' },
      { chatId: worker.id, kind: 'needs_input' },
    ]);
    updateThread(worker.id, { prChecksFailed: false });
    updateThread(review.id, { prChecksFailed: false });
    expect(tracker.flush(null)).toEqual([]);
  });
});
