import { describe, expect, it } from 'vitest';
import { proofAge, proofFromPhoneReply, proofSendBackText } from './phone-proof-types';

describe('proofFromPhoneReply', () => {
  it('reads pairs and the Mac’s wording', () => {
    expect(
      proofFromPhoneReply({
        op: 'proof',
        chatId: 'c1',
        pairs: [
          { label: 'review-tab', title: 'Review tab', at: 5, before: '.context/evidence/1-review-tab-before.png', after: '.context/evidence/5-review-tab-after.png' },
          { label: 'sidebar', title: 'Sidebar', at: 3, after: '.context/evidence/3-sidebar-after.png' },
          { label: 'nothing', title: 'Nothing', at: 1 },
          'junk',
        ],
        approveText: 'Approved.',
        sendBackLead: 'Sent back:',
      }),
    ).toEqual({
      chatId: 'c1',
      pairs: [
        { label: 'review-tab', title: 'Review tab', at: 5, before: '.context/evidence/1-review-tab-before.png', after: '.context/evidence/5-review-tab-after.png' },
        { label: 'sidebar', title: 'Sidebar', at: 3, after: '.context/evidence/3-sidebar-after.png' },
      ],
      approveText: 'Approved.',
      sendBackLead: 'Sent back:',
      loading: false,
    });
  });

  it('ignores other ops and a reply with no chat', () => {
    expect(proofFromPhoneReply({ op: 'pane', chatId: 'c1' })).toBeUndefined();
    expect(proofFromPhoneReply({ op: 'proof', pairs: [] })).toBeUndefined();
  });

  it('falls back to its own wording when the Mac sends none', () => {
    const proof = proofFromPhoneReply({ op: 'proof', chatId: 'c1', pairs: [] });
    expect(proof?.approveText).toMatch(/^Approved from the phone/);
    expect(proof?.sendBackLead).toMatch(/^Sent back from the phone/);
  });
});

describe('proofSendBackText', () => {
  it('matches the core wording: lead, blank line, note', () => {
    expect(proofSendBackText('Lead:', ' Fix the padding. ')).toBe('Lead:\n\nFix the padding.');
    expect(proofSendBackText('Lead:', '  ')).toBe('');
  });
});

describe('proofAge', () => {
  it('words the age of a pair', () => {
    expect(proofAge(0)).toBe('');
    expect(proofAge(1_000, 30_000)).toBe('just now');
    expect(proofAge(0 + 1, 1 + 5 * 60_000)).toBe('5m ago');
    expect(proofAge(1, 1 + 3 * 3_600_000)).toBe('3h ago');
  });
});
