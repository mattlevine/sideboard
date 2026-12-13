import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  proofApproveText,
  proofFromPhoneReply,
  proofGateReason,
  proofSendBackText,
} from '../../../../apps/mobile/phone-proof-types.ts';
import { Orchestrator } from '../orchestrator/orchestrator.js';
import { EVIDENCE_DIR, EVIDENCE_PAIR_LIMIT, evidenceTitle } from '../computer-use/evidence.js';
import { readThread, updateThread } from '../store/thread-store.js';
import { createEmptyThread, writeThread } from '../store/thread-store.js';
import { handleRemoteInbound } from './listen.js';
import { encodePhoneControl, PHONE_CONTROL_PREFIX, takePhoneControl } from './phone-chats.js';
import { phoneMediaReply } from './phone-media.js';
import { phoneProofReply } from './phone-proof.js';

const dirs: string[] = [];

function worktree(files: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'sideboard-phone-proof-'));
  dirs.push(root);
  if (files.length) mkdirSync(join(root, EVIDENCE_DIR), { recursive: true });
  for (const name of files) writeFileSync(join(root, EVIDENCE_DIR, name), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('phone proof op', () => {
  it('parses a proof request for a chat', () => {
    expect(takePhoneControl(encodePhoneControl({ op: 'proof', chatId: ' chat-1 ' }))).toEqual({
      op: 'proof',
      chatId: 'chat-1',
    });
    expect(takePhoneControl(encodePhoneControl({ op: 'proof' } as never))).toBe('invalid');
  });

  it('keeps a prompt’s sendId so the Mac can ack it', () => {
    expect(takePhoneControl(encodePhoneControl({ op: 'prompt', chatId: 'c', text: 'Hi', sendId: ' s1 ' }))).toEqual({
      op: 'prompt',
      chatId: 'c',
      text: 'Hi',
      sendId: 's1',
    });
  });
});

describe('phoneProofReply', () => {
  it('sends each labeled pair, newest first, as worktree paths', async () => {
    const root = worktree([
      '1700000000000-review-tab-before.png',
      '1700000005000-review-tab-after.png',
      '1700000010000-sidebar-before.png',
    ]);
    const reply = await phoneProofReply({ repoPath: '/repo', worktreePath: root }, 'chat-1');
    expect(reply.op).toBe('proof');
    expect(reply.chatId).toBe('chat-1');
    expect(reply.pairs).toEqual([
      {
        label: 'sidebar',
        title: 'Sidebar',
        at: 1700000010000,
        before: `${EVIDENCE_DIR}/1700000010000-sidebar-before.png`,
      },
      {
        label: 'review-tab',
        title: 'Review tab',
        at: 1700000005000,
        before: `${EVIDENCE_DIR}/1700000000000-review-tab-before.png`,
        after: `${EVIDENCE_DIR}/1700000005000-review-tab-after.png`,
      },
    ]);
  });

  it('is empty when the worktree has no captures', async () => {
    const reply = await phoneProofReply({ repoPath: '/repo', worktreePath: worktree([]) }, 'chat-1');
    expect(reply).toEqual({ op: 'proof', chatId: 'chat-1', pairs: [] });
  });

  it('has no pairs for the global workspace', async () => {
    const reply = await phoneProofReply({ repoPath: '', worktreePath: '' }, 'orch');
    expect(reply.pairs).toEqual([]);
  });

  it('caps the list at the newest pairs', async () => {
    const files = Array.from({ length: EVIDENCE_PAIR_LIMIT + 3 }, (_, i) => `${1700000000000 + i * 1000}-shot-${i}-after.png`);
    const reply = await phoneProofReply({ repoPath: '/repo', worktreePath: worktree(files) }, 'chat-1');
    expect(reply.pairs).toHaveLength(EVIDENCE_PAIR_LIMIT);
    expect(reply.pairs[0]?.label).toBe(`shot-${EVIDENCE_PAIR_LIMIT + 2}`);
  });

  it('pair paths load over the existing media op', async () => {
    const root = worktree(['1700000000000-review-tab-before.png']);
    const reply = await phoneProofReply({ repoPath: '/repo', worktreePath: root }, 'chat-1');
    const path = reply.pairs[0]?.before ?? '';
    const media = await phoneMediaReply(root, 'chat-1', path);
    expect(media.dataUrl).toMatch(/^data:image\/png;base64,/);
  });
});

describe('evidenceTitle', () => {
  it('titles a label like the desktop Proof tab', () => {
    expect(evidenceTitle('review-tab')).toBe('Review tab');
    expect(evidenceTitle('')).toBe('Window');
  });
});

describe('phone parity', () => {
  it('the phone reads the reply the Mac sends', async () => {
    const root = worktree(['1700000000000-review-tab-before.png', '1700000005000-review-tab-after.png']);
    const reply = await phoneProofReply({ repoPath: '/repo', worktreePath: root }, 'chat-1');
    const { op: _op, ...rest } = reply;
    const proof = proofFromPhoneReply(JSON.parse(JSON.stringify(reply)));
    expect(proof).toEqual({ ...rest, loading: false });
    // Approve opens only once both sides of a pair drew, and names only that pair.
    const pair = proof!.pairs[0]!;
    expect(proofGateReason(proof!.pairs, new Set([pair.before!]))).toBeTruthy();
    expect(proofGateReason(proof!.pairs, new Set([pair.before!, pair.after!]))).toBeNull();
    expect(proofApproveText([pair])).toContain('(Review tab)');
    expect(proofSendBackText([pair], ' Fix it. ')).toMatch(/\(Review tab\)\. Change this before it is ready:\n\nFix it\.$/);
  });
});

describe('proof over the phone link', () => {
  it('answers a proof command for a workspace chat, and an unknown chat with an error', async () => {
    const root = worktree(['1700000000000-review-tab-before.png', '1700000005000-review-tab-after.png']);
    const thread = createEmptyThread({
      title: 'proof',
      sourceType: 'branch',
      sourceRef: 'proof',
      branchName: 'thread/proof',
      worktreePath: root,
      repoPath: '/tmp/sideboard-proof-repo',
      agent: 'claude',
    });
    writeThread(thread);
    const replies: unknown[] = [];
    const onOutbound = (msg: { type: string; text?: string }) => {
      if (msg.type === 'assistant' && msg.text?.startsWith(PHONE_CONTROL_PREFIX)) replies.push(JSON.parse(msg.text.slice(PHONE_CONTROL_PREFIX.length)));
    };
    handleRemoteInbound(encodePhoneControl({ op: 'proof', chatId: thread.id }), { deviceId: 'phone-1', onOutbound });
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(replies[0]).toMatchObject({ op: 'proof', chatId: thread.id, pairs: [{ label: 'review-tab', title: 'Review tab' }] });

    handleRemoteInbound(encodePhoneControl({ op: 'proof', chatId: 'nope' }), { deviceId: 'phone-1', onOutbound });
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(replies[1]).toEqual({ op: 'error', chatId: 'nope', message: 'That agent is not on this Mac.' });
  });
});

describe('received ack', () => {
  it('acks a prompt with a sendId once this Mac has it, and not one for a missing chat', async () => {
    const thread = createEmptyThread({
      title: 'ack',
      sourceType: 'branch',
      sourceRef: 'ack',
      branchName: 'thread/ack',
      worktreePath: worktree([]),
      repoPath: '/tmp/sideboard-ack-repo',
      agent: 'claude',
    });
    writeThread(thread);
    vi.spyOn(Orchestrator.prototype, 'send').mockImplementation(async (id) => readThread(String(id))!);
    vi.spyOn(Orchestrator.prototype, 'waitForTurn').mockImplementation(async (id) => {
      updateThread(String(id), { status: 'idle' });
      return readThread(String(id))!;
    });
    const replies: Array<{ op?: string; sendId?: string; chatId?: string }> = [];
    const onOutbound = (msg: { type: string; text?: string }) => {
      if (msg.type === 'assistant' && msg.text?.startsWith(PHONE_CONTROL_PREFIX)) replies.push(JSON.parse(msg.text.slice(PHONE_CONTROL_PREFIX.length)));
    };
    handleRemoteInbound(encodePhoneControl({ op: 'prompt', chatId: thread.id, text: 'Approved.', sendId: 's1' }), {
      deviceId: 'phone-1',
      onOutbound,
    });
    expect(replies[0]).toEqual({ op: 'received', chatId: thread.id, sendId: 's1' });

    handleRemoteInbound(encodePhoneControl({ op: 'prompt', chatId: 'gone', text: 'Approved.', sendId: 's2' }), {
      deviceId: 'phone-1',
      onOutbound,
    });
    await vi.waitFor(() => expect(replies.some((r) => r.op === 'error' && r.chatId === 'gone')).toBe(true));
    expect(replies.some((r) => r.op === 'received' && r.sendId === 's2')).toBe(false);
  });

  it('acks a retried sendId again but runs that prompt only once', async () => {
    const thread = createEmptyThread({
      title: 'retry',
      sourceType: 'branch',
      sourceRef: 'retry',
      branchName: 'thread/retry',
      worktreePath: worktree([]),
      repoPath: '/tmp/sideboard-retry-repo',
      agent: 'claude',
    });
    writeThread(thread);
    const send = vi.spyOn(Orchestrator.prototype, 'send').mockImplementation(async (id) => readThread(String(id))!);
    vi.spyOn(Orchestrator.prototype, 'waitForTurn').mockImplementation(async (id) => {
      updateThread(String(id), { status: 'idle' });
      return readThread(String(id))!;
    });
    const acks: string[] = [];
    const onOutbound = (msg: { type: string; text?: string }) => {
      if (msg.type !== 'assistant' || !msg.text?.startsWith(PHONE_CONTROL_PREFIX)) return;
      const reply = JSON.parse(msg.text.slice(PHONE_CONTROL_PREFIX.length)) as { op?: string; sendId?: string };
      if (reply.op === 'received' && reply.sendId) acks.push(reply.sendId);
    };
    const prompt = encodePhoneControl({ op: 'prompt', chatId: thread.id, text: 'Approved.', sendId: 'retry-1' });
    handleRemoteInbound(prompt, { deviceId: 'phone-1', onOutbound });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    handleRemoteInbound(prompt, { deviceId: 'phone-1', onOutbound });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(acks).toEqual(['retry-1', 'retry-1']);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
