import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { outboundDraftsPath, outboundDraftView, recordOutboundDraftAnswer } from '../store/outbound-drafts.js';
import { phoneListAsk, phoneListDraft } from './phone-list-ask.js';

const POST = 'Sideboard now shows drafts on the phone → Needs you.';
const postAsk = (question = POST) => [
  { question, header: 'Post to X', options: [{ label: 'Post' }, { label: "Don't post" }] },
];
const imageAsk = (question: string) => [
  { question, header: 'Upload image', options: [{ label: 'Upload' }, { label: "Don't upload" }] },
];

let home: string;
let tree: string;
let other: string;

/** A pending draft in `tree` unless the fields say otherwise. */
const pending = (fields: Record<string, unknown>) => ({
  id: 'a',
  pr: 545,
  repo: 'o/r',
  worktreePath: tree,
  status: 'pending',
  createdAt: '2026-12-11T10:00:00.000Z',
  ...fields,
});

function writeDrafts(file: string, ...drafts: Array<Record<string, unknown>>) {
  mkdirSync(join(home, '.sideboard'), { recursive: true });
  writeFileSync(join(home, '.sideboard', file), JSON.stringify({ drafts: Object.fromEntries(drafts.map((d) => [d.id, d])) }));
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'sb-phone-draft-home-')));
  tree = realpathSync(mkdtempSync(join(tmpdir(), 'sb-phone-draft-tree-')));
  other = realpathSync(mkdtempSync(join(tmpdir(), 'sb-phone-draft-other-')));
});

afterEach(() => {
  for (const dir of [home, tree, other]) rmSync(dir, { recursive: true, force: true });
});

describe('outboundDraftView', () => {
  it('matches the desktop row: worktree paths, with gone and outside images flagged', () => {
    writeDrafts(
      'image-drafts.json',
      pending({
        caption: 'Before and after',
        images: [
          { path: join(tree, 'shots', 'gone.png'), sha256: 'x' },
          { path: join(other, 'elsewhere.png'), sha256: 'y' },
        ],
      }),
    );
    expect(outboundDraftView('image', 'Before and after', tree, outboundDraftsPath('image', home))).toEqual({
      pr: 545,
      repo: 'o/r',
      images: [
        { path: 'shots/gone.png', missing: true },
        { path: join(other, 'elsewhere.png'), outside: true },
      ],
    });
    expect(outboundDraftView('image', 'Before and after', other, outboundDraftsPath('image', home))).toBeNull();
  });
});

describe('phoneListDraft', () => {
  it('is null for an ask that is not a draft', () => {
    const ask = [{ question: 'Which?', header: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }];
    expect(phoneListDraft(ask, tree, home)).toBeNull();
  });

  it('gives the PR and the post image as a worktree path', () => {
    mkdirSync(join(tree, '.context'), { recursive: true });
    writeFileSync(join(tree, '.context', 'card.png'), 'png');
    writeDrafts('x-post-drafts.json', pending({ text: POST, image: join(tree, '.context', 'card.png') }));
    expect(phoneListDraft(postAsk(), tree, home)).toEqual({
      kind: 'post',
      approve: 'Post',
      decline: "Don't post",
      pr: 545,
      repo: 'o/r',
      images: ['.context/card.png'],
    });
  });

  it('counts images that are gone or outside the checkout, and never sends their paths', () => {
    writeDrafts(
      'image-drafts.json',
      pending({
        caption: 'Before and after',
        images: [
          { path: join(tree, 'shots', 'gone.png'), sha256: 'x' },
          { path: join(other, 'secret', 'elsewhere.png'), sha256: 'y' },
        ],
      }),
    );
    const draft = phoneListDraft(imageAsk('Before and after'), tree, home);
    expect(draft).toMatchObject({ images: [], unseen: 2 });
    expect(JSON.stringify(draft)).not.toContain('elsewhere');
  });

  it('does not show another chat’s draft with the same text', () => {
    writeDrafts('x-post-drafts.json', pending({ text: POST, worktreePath: other }));
    expect(phoneListDraft(postAsk(), tree, home)).toEqual({ kind: 'post', approve: 'Post', decline: "Don't post", images: [] });
  });

  it('treats an unreadable drafts file or a malformed entry as no draft', () => {
    mkdirSync(join(home, '.sideboard', 'x-post-drafts.json'), { recursive: true });
    expect(phoneListDraft(postAsk(), tree, home)?.pr).toBeUndefined();
    writeDrafts('image-drafts.json', pending({ caption: 'Bad', worktreePath: 42, images: [] }));
    expect(phoneListDraft(imageAsk('Bad'), tree, home)?.pr).toBeUndefined();
  });
});

describe('phoneListAsk', () => {
  it('keeps the header and adds the draft only for a draft ask', () => {
    const plain = phoneListAsk([{ question: 'Q', header: ' Pick ', options: [{ label: 'A' }] }], tree, home);
    expect(plain).toEqual({ questions: [{ question: 'Q', header: 'Pick', options: [{ label: 'A' }] }] });
    const post = phoneListAsk(postAsk(), tree, home);
    expect(post.questions[0]?.question).toBe(POST);
    expect(post.draft?.kind).toBe('post');
  });

  it('the label the phone sends approves or declines the draft the row showed', () => {
    const draft = pending({ text: POST });
    writeDrafts('x-post-drafts.json', draft);
    const row = phoneListAsk(postAsk(), tree, home).draft!;
    expect(recordOutboundDraftAnswer(postAsk(), row.approve, tree, { home })?.status).toBe('approved');
    writeDrafts('x-post-drafts.json', draft);
    expect(recordOutboundDraftAnswer(postAsk(), row.decline, tree, { home })?.status).toBe('declined');
    writeDrafts('x-post-drafts.json', draft);
    expect(recordOutboundDraftAnswer(postAsk(), row.approve, other, { home })).toBeNull();
  });
});
