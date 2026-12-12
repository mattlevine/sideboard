import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { proofFromPhoneReply, proofSendBackText } from '../../../../apps/mobile/phone-proof-types.ts';
import { EVIDENCE_DIR, evidenceTitle } from '../computer-use/evidence.js';
import { createEmptyThread, writeThread } from '../store/thread-store.js';
import { handleRemoteInbound } from './listen.js';
import { encodePhoneControl, takePhoneControl } from './phone-chats.js';
import { phoneMediaReply } from './phone-media.js';
import {
  PHONE_PROOF_MAX_PAIRS,
  phoneProofApproveText,
  phoneProofReply,
  phoneProofSendBackLead,
  phoneProofSendBackText,
} from './phone-proof.js';

const dirs: string[] = [];

function worktree(files: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'sideboard-phone-proof-'));
  dirs.push(root);
  if (files.length) mkdirSync(join(root, EVIDENCE_DIR), { recursive: true });
  for (const name of files) writeFileSync(join(root, EVIDENCE_DIR, name), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  return root;
}

afterEach(() => {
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
    expect(reply.approveText).toBe(
      'Approved from the phone. I reviewed the before and after captures (Sidebar, Review tab) and the UI change looks right. Nothing to change.',
    );
    expect(reply.sendBackLead).toBe(
      'Sent back from the phone after reviewing the before and after captures (Sidebar, Review tab). Change this before it is ready:',
    );
  });

  it('is empty, with the same buttons wording, when the worktree has no captures', async () => {
    const reply = await phoneProofReply({ repoPath: '/repo', worktreePath: worktree([]) }, 'chat-1');
    expect(reply.pairs).toEqual([]);
    expect(reply.approveText).toContain('the before and after captures and');
  });

  it('has no pairs for the global workspace', async () => {
    const reply = await phoneProofReply({ repoPath: '', worktreePath: '' }, 'orch');
    expect(reply.pairs).toEqual([]);
  });

  it('caps the list at the newest pairs', async () => {
    const files = Array.from({ length: PHONE_PROOF_MAX_PAIRS + 3 }, (_, i) => `${1700000000000 + i * 1000}-shot-${i}-after.png`);
    const reply = await phoneProofReply({ repoPath: '/repo', worktreePath: worktree(files) }, 'chat-1');
    expect(reply.pairs).toHaveLength(PHONE_PROOF_MAX_PAIRS);
    expect(reply.pairs[0]?.label).toBe(`shot-${PHONE_PROOF_MAX_PAIRS + 2}`);
  });

  it('pair paths load over the existing media op', async () => {
    const root = worktree(['1700000000000-review-tab-before.png']);
    const reply = await phoneProofReply({ repoPath: '/repo', worktreePath: root }, 'chat-1');
    const path = reply.pairs[0]?.before ?? '';
    const media = await phoneMediaReply(root, 'chat-1', path);
    expect(media.dataUrl).toMatch(/^data:image\/png;base64,/);
  });
});

describe('proof wording', () => {
  it('names at most four surfaces', () => {
    const pairs = ['a', 'b', 'c', 'd', 'e', 'f'].map((label, i) => ({ label, title: evidenceTitle(label), at: i }));
    expect(phoneProofApproveText(pairs)).toContain('(A, B, C, D, and 2 more)');
    expect(phoneProofSendBackLead(pairs)).toContain('(A, B, C, D, and 2 more)');
  });

  it('puts the note under the lead, and an empty note sends nothing', () => {
    expect(phoneProofSendBackText('Lead:', '  Button is clipped.  ')).toBe('Lead:\n\nButton is clipped.');
    expect(phoneProofSendBackText('Lead:', '   ')).toBe('');
  });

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
    expect(proofFromPhoneReply(JSON.parse(JSON.stringify(reply)))).toEqual({ ...rest, loading: false });
  });

  it('the phone composes Send back the same way', () => {
    expect(proofSendBackText('Lead:', ' Fix it. ')).toBe(phoneProofSendBackText('Lead:', ' Fix it. '));
    expect(proofSendBackText('Lead:', ' ')).toBe(phoneProofSendBackText('Lead:', ' '));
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
      const prefix = encodePhoneControl({ op: 'list' }).slice(0, -JSON.stringify({ op: 'list' }).length);
      if (msg.type === 'assistant' && msg.text?.startsWith(prefix)) replies.push(JSON.parse(msg.text.slice(prefix.length)));
    };
    handleRemoteInbound(encodePhoneControl({ op: 'proof', chatId: thread.id }), { deviceId: 'phone-1', onOutbound });
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(replies[0]).toMatchObject({ op: 'proof', chatId: thread.id, pairs: [{ label: 'review-tab', title: 'Review tab' }] });

    handleRemoteInbound(encodePhoneControl({ op: 'proof', chatId: 'nope' }), { deviceId: 'phone-1', onOutbound });
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(replies[1]).toEqual({ op: 'error', chatId: 'nope', message: 'That agent is not on this Mac.' });
  });
});
