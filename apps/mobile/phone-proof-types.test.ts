import { describe, expect, it } from 'vitest';
import {
  proofAge,
  opensOnProof,
  proofAnswerSendId,
  proofApproveText,
  proofEvidenceKey,
  proofFromPhoneReply,
  proofGateReason,
  proofSendBackText,
  seenProofPairs,
  type PhoneProofPair,
} from './phone-proof-types';

const full: PhoneProofPair = { label: 'review-tab', title: 'Review tab', at: 5, before: 'b1', after: 'a1' };
const half: PhoneProofPair = { label: 'sidebar', title: 'Sidebar', at: 3, after: 'a2' };

describe('proofFromPhoneReply', () => {
  it('reads pairs, dropping a pair with no capture', () => {
    expect(
      proofFromPhoneReply({ op: 'proof', chatId: 'c1', pairs: [full, half, { label: 'nothing', title: 'Nothing', at: 1 }, 'junk'] }),
    ).toEqual({ chatId: 'c1', pairs: [full, half], loading: false });
  });

  it('ignores other ops and a reply with no chat', () => {
    expect(proofFromPhoneReply({ op: 'pane', chatId: 'c1' })).toBeUndefined();
    expect(proofFromPhoneReply({ op: 'proof', pairs: [] })).toBeUndefined();
  });
});

describe('Approve gate', () => {
  it('opens only when both sides of a pair drew on the phone', () => {
    expect(proofGateReason([full, half], new Set())).toBe('Load a pair’s before and after to decide.');
    expect(proofGateReason([full, half], new Set(['b1', 'a2']))).toBe('Load a pair’s before and after to decide.');
    expect(proofGateReason([full, half], new Set(['b1', 'a1']))).toBeNull();
    expect(seenProofPairs([full, half], new Set(['b1', 'a1', 'a2']))).toEqual([full]);
  });

  it('says so when no pair is complete', () => {
    expect(proofGateReason([half], new Set(['a2']))).toBe('No pair has both a before and an after yet.');
  });
});

describe('answer wording', () => {
  it('names only the pairs the person saw', () => {
    expect(proofApproveText([full])).toBe(
      'Approved from the phone. I reviewed the before and after captures (Review tab) and the UI change looks right. Nothing to change.',
    );
    const many = ['A', 'B', 'C', 'D', 'E', 'F'].map((title, at) => ({ ...full, title, at }));
    expect(proofApproveText(many)).toContain('(A, B, C, D, and 2 more)');
  });

  it('puts the note under the lead, and an empty note sends nothing', () => {
    expect(proofSendBackText([full], ' Fix the padding. ')).toBe(
      'Sent back from the phone after reviewing the before and after captures (Review tab). Change this before it is ready:\n\nFix the padding.',
    );
    expect(proofSendBackText([full], '  ')).toBe('');
  });
});

describe('proofEvidenceKey', () => {
  it('changes with a new capture, not with a refresh of the same set', () => {
    const key = proofEvidenceKey({ chatId: 'c1', pairs: [full] });
    expect(proofEvidenceKey({ chatId: 'c1', pairs: [{ ...full }] })).toBe(key);
    expect(proofEvidenceKey({ chatId: 'c1', pairs: [{ ...full, after: 'a9' }] })).not.toBe(key);
    expect(proofEvidenceKey({ chatId: 'c2', pairs: [full] })).not.toBe(key);
    expect(proofEvidenceKey(null)).toBe('');
  });
});

describe('proofAge', () => {
  it('words the age of a pair', () => {
    expect(proofAge(0)).toBe('');
    expect(proofAge(1_000, 30_000)).toBe('just now');
    expect(proofAge(1, 1 + 5 * 60_000)).toBe('5m ago');
    expect(proofAge(1, 1 + 3 * 3_600_000)).toBe('3h ago');
  });
});

describe('proofAnswerSendId', () => {
  const failed = { kind: 'approve' as const, sendId: 's1', text: 'Approved.', status: 'failed' as const, chatId: 'c1' };
  const fresh = () => 's2';

  it('keeps the id when a failed answer is retried with the same text, so the Mac can drop a repeat', () => {
    expect(proofAnswerSendId(failed, { kind: 'approve', chatId: 'c1', text: 'Approved.' }, fresh)).toBe('s1');
  });

  it('takes a new id for a first answer, a changed note, another kind or chat, or after a sent answer', () => {
    expect(proofAnswerSendId(null, { kind: 'approve', chatId: 'c1', text: 'Approved.' }, fresh)).toBe('s2');
    expect(proofAnswerSendId(failed, { kind: 'approve', chatId: 'c1', text: 'Approved, with a change.' }, fresh)).toBe('s2');
    expect(proofAnswerSendId(failed, { kind: 'send-back', chatId: 'c1', text: 'Approved.' }, fresh)).toBe('s2');
    expect(proofAnswerSendId(failed, { kind: 'approve', chatId: 'c2', text: 'Approved.' }, fresh)).toBe('s2');
    expect(proofAnswerSendId({ ...failed, status: 'sent' }, { kind: 'approve', chatId: 'c1', text: 'Approved.' }, fresh)).toBe('s2');
  });
});

describe('completion verdict', () => {
  const full = { label: 'sidebar', title: 'Sidebar', at: 1, before: 'b1', after: 'a1' };
  const check = {
    status: 'limit',
    title: 'Done-when not met',
    tone: 'err' as const,
    note: 'Sent back 2 of 2. Left for you.',
    misses: ['No test covers the retry limit.', 'The doc is unchanged.'],
    meta: '3 checks',
    at: '2026-12-23T10:00:00.000Z',
    sendBack: true,
  };

  it('reads the verdict from the Mac, and leaves it out when there is none', () => {
    expect(proofFromPhoneReply({ op: 'proof', chatId: 'c1', pairs: [], check })?.check).toEqual(check);
    expect(proofFromPhoneReply({ op: 'proof', chatId: 'c1', pairs: [] })).not.toHaveProperty('check');
    for (const status of ['checking', 'met', 'sent_back', 'limit', 'error']) {
      const reply = proofFromPhoneReply({ op: 'proof', chatId: 'c1', pairs: [], check: { ...check, status, sendBack: false } });
      expect(reply?.check).toMatchObject({ status, sendBack: false });
    }
  });

  it('Send back carries the misses, with or without a note or a capture', () => {
    expect(proofSendBackText([], '', check)).toBe(
      'Sent back from the phone: Done-when not met. Fix what is missing before it is ready:\n\n- No test covers the retry limit.\n- The doc is unchanged.',
    );
    const noted = proofSendBackText([full], ' Start with the test. ', check);
    expect(noted).toContain('I reviewed the before and after captures (Sidebar).');
    expect(noted.endsWith('- The doc is unchanged.\n\nStart with the test.')).toBe(true);
    // A verdict that does not ask to be sent back keeps the capture wording: no note, nothing sent.
    expect(proofSendBackText([full], '', { ...check, sendBack: false })).toBe('');
  });

  it('starts the decision over for a new verdict, not when it is answered', () => {
    const before = proofEvidenceKey({ chatId: 'c1', pairs: [], check: { ...check, status: 'checking', sendBack: false } });
    const unmet = proofEvidenceKey({ chatId: 'c1', pairs: [], check });
    expect(unmet).not.toBe(before);
    expect(proofEvidenceKey({ chatId: 'c1', pairs: [], check: { ...check, sendBack: false } })).toBe(unmet);
  });
});

describe('opensOnProof', () => {
  const flagged = { id: 'c1', proof: true };
  const pushed = { orchestration: [], projects: [{ worktrees: [{ chats: [flagged, { id: 'c2' }] }] }] };

  it('reads the rows it is given, so a tap on a cold start lands on Proof', () => {
    expect(opensOnProof('c1', { orchestration: [], projects: [] })).toBe(false); // nothing rendered yet
    expect(opensOnProof('c1', pushed)).toBe(true);
    expect(opensOnProof('c1', { orchestration: [flagged], projects: [] })).toBe(true);
  });

  it('leaves every other chat on the transcript', () => {
    expect(opensOnProof('c2', pushed)).toBe(false);
    expect(opensOnProof('gone', pushed)).toBe(false);
  });
});
