import { describe, expect, it } from 'vitest';
import { COMMENT_SERVICES as CORE_COMMENT_SERVICES, commentPostDescription } from '../store/outbound-autonomy.js';
import {
  COMMENT_SERVICES,
  canAnswerInline,
  draftDetail,
  draftUnseenNote,
  headerHasWork,
  needsYouRowReason,
  rowDraft,
  rowReason,
  rowShowsAsk,
  withPhoneViewport,
  type PhoneListDraft,
} from '../../../../apps/mobile/phone-display.ts';

describe('rowReason', () => {
  it('drops the chat title the reason repeats', () => {
    expect(rowReason('Waiting for plan approval: Answer from the phone', 'Answer from the phone')).toBe(
      'Waiting for plan approval',
    );
    expect(rowReason('Which action should the empty Board lead with?', 'Empty state')).toBe(
      'Which action should the empty Board lead with?',
    );
    expect(rowReason(undefined, 'x')).toBe('');
  });
});

describe('headerHasWork', () => {
  const base = { branch: 'b', additions: 0, deletions: 0, unpushed: 0, dirty: false, ready: true };
  it('hides the Create PR row on a fresh workspace', () => {
    expect(headerHasWork(base)).toBe(false);
    expect(headerHasWork({ ...base, dirty: true })).toBe(true);
    expect(headerHasWork({ ...base, unpushed: 2 })).toBe(true);
    expect(headerHasWork({ ...base, prNumber: '12' })).toBe(true);
  });
});

describe('withPhoneViewport', () => {
  it('adds a device-width viewport once', () => {
    const doc = '<!DOCTYPE html><html><head><title>T</title></head><body><header>x</header></body></html>';
    const out = withPhoneViewport(doc);
    expect(out).toContain('<head><meta name="viewport" content="width=device-width, initial-scale=1"><title>');
    expect(withPhoneViewport(out)).toBe(out);
    expect(withPhoneViewport('<html><body><header>x</header></body></html>')).toContain(
      '<html><head><meta name="viewport"',
    );
  });
});

describe('Post and Image draft rows', () => {
  const post: PhoneListDraft = { kind: 'post', approve: 'Post', decline: "Don't post", pr: 545, repo: 'o/r', images: [] };
  const image: PhoneListDraft = {
    kind: 'image',
    approve: 'Upload',
    decline: "Don't upload",
    pr: 12,
    repo: 'o/r',
    images: ['shots/a.png'],
    unseen: 2,
  };

  it('names the row by its kind instead of the blocked reason', () => {
    const ask = { questions: [{ header: 'Post to X' }], draft: post };
    expect(needsYouRowReason({ title: 'Ship', blockedReason: 'Waiting on you: Ship', ask })).toBe('Post to X');
    expect(needsYouRowReason({ title: 'Ship', blockedReason: 'Waiting on you: Ship', ask: { questions: [{ header: 'Pick' }] } })).toBe(
      'Waiting on you',
    );
  });

  it('says what the button sends, like the desktop row', () => {
    expect(draftDetail(post)).toBe('Ship note for PR #545. Nothing reaches X until you tap Post.');
    expect(draftDetail({ ...post, images: ['card.png'] })).toBe(
      'Ship note for PR #545 with the image below. Nothing reaches X until you tap Post.',
    );
    expect(draftDetail(image)).toBe(
      'These 3 images and caption, as a comment on PR #12 in o/r. Nothing reaches GitHub until you tap Upload.',
    );
    expect(draftDetail({ ...image, images: ['a.png'], unseen: undefined })).toMatch(/^This image and caption/);
    expect(draftDetail({ ...post, images: [], unseen: 1 })).toMatch(/with the image below/);
  });

  it('says when no draft is on file, so the button cannot send', () => {
    expect(draftDetail({ kind: 'post', approve: 'Post', decline: "Don't post", images: [] })).toBe(
      'No draft on file for this text, so Post cannot reach X yet. Open the chat to ask for a new draft.',
    );
    expect(draftDetail({ kind: 'image', approve: 'Upload', decline: "Don't upload", images: [] })).toMatch(
      /^No draft on file for this caption, so Upload cannot reach GitHub yet/,
    );
  });

  it('says how many images it cannot show', () => {
    expect(draftUnseenNote(image)).toBe(
      '2 images can’t be shown here (no longer on this Mac, or outside the checkout). Open the chat before you answer.',
    );
    expect(draftUnseenNote(post)).toBe('');
  });
});

describe('Comment draft rows', () => {
  const comment: PhoneListDraft = {
    kind: 'comment',
    approve: 'Post',
    decline: "Don't post",
    pr: 12,
    repo: 'o/r',
    images: [],
    comment: { service: 'github', target: 'o/r#12' },
    draftId: '0123456789abcdef',
  };
  const ask = (target: string) => ({
    options: [
      { label: 'Post', description: commentPostDescription(target, '0123456789abcdef') },
      { label: "Don't post", description: 'Nothing is posted.' },
    ],
  });
  /** What an older Mac sent for a comment ask: no destination, no id. */
  const older: PhoneListDraft = { kind: 'comment', approve: 'Post', decline: "Don't post", images: [] };

  it('says where the comment goes, like the desktop row', () => {
    expect(draftDetail(comment)).toBe('Comment on o/r#12, posted as you. Nothing reaches GitHub until you tap Post.');
    expect(draftDetail({ ...comment, pr: 0, repo: '', comment: { service: 'linear', target: 'ENG-123' } })).toBe(
      'Comment on ENG-123, posted as you. Nothing reaches Linear until you tap Post.',
    );
    expect(needsYouRowReason({ title: 'Fix', ask: { questions: [{ header: 'Post comment' }], draft: comment } })).toBe(
      'Post comment',
    );
  });

  it('says when no draft is on file, so Post cannot send', () => {
    const missing: PhoneListDraft = { ...older, draftId: '0123456789abcdef' };
    expect(draftDetail(missing)).toBe(
      'No draft on file for this comment, so Post cannot send it yet. Open the chat to ask for a new draft.',
    );
    expect(rowDraft(missing, ask('o/r#12 on GitHub'))).toBe(missing);
  });

  it('names the services core does', () => {
    expect(COMMENT_SERVICES).toEqual(CORE_COMMENT_SERVICES);
  });

  it('reads the destination from the ask only for an older Mac', () => {
    expect(draftDetail(rowDraft(older, ask('o/r#12 on GitHub')))).toBe(
      'Comment on o/r#12 — may already be answered. Nothing reaches GitHub until you tap Post.',
    );
    expect(rowDraft(older, ask('Ship it on Friday on AbleTime')).comment).toEqual({
      service: 'abletime',
      target: 'Ship it on Friday',
    });
    expect(rowDraft(older, { options: [{ label: 'Post' }] })).toBe(older);
    expect(rowDraft(comment, ask('o/r#99 on GitHub'))).toBe(comment);
  });
});

describe('rowShowsAsk', () => {
  it('is true only for a plain ask with choices that nothing else answers first', () => {
    const ask = { questions: [{ options: [{ label: 'A' }] }] };
    expect(rowShowsAsk({ ask })).toBe(true);
    expect(rowShowsAsk({ ask: { questions: [{ options: [] }] } })).toBe(false);
    expect(rowShowsAsk({ ask: { ...ask, draft: { kind: 'post' } } })).toBe(false);
    expect(rowShowsAsk({ ask, permission: { id: 'p' } })).toBe(false);
    expect(rowShowsAsk({ ask, plan: { text: 'Implement' } })).toBe(false);
    expect(rowShowsAsk({})).toBe(false);
  });
});

describe('canAnswerInline', () => {
  it('answers a permission, plan, decision, or an ask with choices in place', () => {
    expect(canAnswerInline({ permission: { id: 'p' } })).toBe(true);
    expect(canAnswerInline({ plan: { text: 'Implement' } })).toBe(true);
    expect(canAnswerInline({ decision: { fields: [{}] } })).toBe(true);
    expect(canAnswerInline({ ask: { questions: [{ options: [{}] }] } })).toBe(true);
    expect(canAnswerInline({ ask: { questions: [{ options: [] }] } })).toBe(false);
    expect(canAnswerInline({})).toBe(false);
  });
});
