import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listEvidencePairs } from '../computer-use/evidence.js';
import { formatPlanQuestionAnswers } from '../plan/ask-user.js';
import {
  DEFAULT_OUTBOUND_POLICY,
  OUTBOUND_DRAFT_ASKS,
  OUTBOUND_KINDS,
  outboundDraftAnswer,
  outboundDraftAskKind,
  normalizeOutboundPolicies,
  outboundDraftLookup,
  resolveOutboundPolicy,
  strictestOutboundPolicy,
  type OutboundPolicies,
  type PostDraftAskQuestion,
} from './outbound-autonomy.js';
import {
  commentGate,
  findPendingOutboundDraft,
  finishCommentSend,
  outboundDraftView,
  outboundDraftsPath,
  readOutboundDrafts,
  recordOutboundDraftAnswer,
  type CommentInput,
} from './outbound-drafts.js';

const POST_MJS = resolve(__dirname, '../../../../.claude/skills/announce-on-x/post.mjs');
const UPLOAD_MJS = resolve(__dirname, '../../../../.claude/skills/pr-images/upload.mjs');
const GATE_MJS = resolve(__dirname, '../../../../scripts/outbound-gate.mjs');

const postDraftsPath = (home?: string) => outboundDraftsPath('post', home);
const readPostDrafts = (path: string) => readOutboundDrafts('post', path);
const findPendingPostDraft = (text: string, worktree: string, path: string) =>
  findPendingOutboundDraft('post', text, worktree, path);
const { post: POST, image: IMAGE } = OUTBOUND_DRAFT_ASKS;
const isPostDraftAsk = (q: PostDraftAskQuestion[]) => outboundDraftAskKind(q) === 'post';
const isImageDraftAsk = (q: PostDraftAskQuestion[]) => outboundDraftAskKind(q) === 'image';
/** The answer to a post ask only. */
const postDraftAnswer = (q: PostDraftAskQuestion[], message: string) => {
  const got = outboundDraftAnswer(q, message);
  return got?.kind === 'post' ? got.answer : null;
};

function askFor(text: string) {
  return [
    {
      header: POST.header,
      question: text,
      multiSelect: false,
      options: [{ label: POST.approve }, { label: POST.decline }],
    },
  ];
}

function answer(text: string, label: string): string {
  return formatPlanQuestionAnswers(askFor(text), [{ questionIndex: 0, selected: [label] }]);
}

describe('outbound autonomy setting', () => {
  const prevHome = process.env.HOME;
  const prevAppData = process.env.SIDEBOARD_APP_DATA;
  let home = '';

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'sb-outbound-'));
    process.env.HOME = home;
    process.env.SIDEBOARD_APP_DATA = join(home, 'app');
  });

  afterEach(() => {
    process.env.HOME = prevHome;
    if (prevAppData == null) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prevAppData;
    rmSync(home, { recursive: true, force: true });
    vi.resetModules();
  });

  it('asks for every kind by default', async () => {
    const mod = await import('./app-settings.js');
    expect(DEFAULT_OUTBOUND_POLICY).toBe('ask');
    for (const kind of OUTBOUND_KINDS) {
      expect(mod.resolveProjectOutboundPolicy(kind, '/repo/app')).toBe('ask');
      expect(mod.resolveProjectOutboundPolicy(kind, null)).toBe('ask');
    }
  });

  it('stores a project choice, matches worktrees under it, and resets with null', async () => {
    const mod = await import('./app-settings.js');
    const saved = mod.updateProjectProfileSettings('/repo/app', { outbound: { post: 'never' } });
    expect(saved.projects['/repo/app']).toEqual({ outbound: { post: 'never' } });
    expect(mod.resolveProjectOutboundPolicy('post', '/repo/app')).toBe('never');
    expect(mod.resolveProjectOutboundPolicy('post', '/repo/app/sub')).toBe('never');
    expect(mod.resolveProjectOutboundPolicy('merge', '/repo/app')).toBe('ask');
    expect(mod.resolveProjectOutboundPolicy('post', '/repo/other')).toBe('ask');

    mod.updateProjectProfileSettings('/repo/app', { outbound: { post: 'allow' } });
    expect(mod.resolveProjectOutboundPolicy('post', '/repo/app')).toBe('allow');

    const reset = mod.updateProjectProfileSettings('/repo/app', { outbound: { post: null } });
    expect(reset.projects['/repo/app']).toBeUndefined();
    expect(mod.resolveProjectOutboundPolicy('post', '/repo/app')).toBe('ask');

    // A project stores Ask (it can hold under an Allow above); all projects drop it.
    // Unknown kinds and values are dropped.
    expect(normalizeOutboundPolicies({ post: 'ask', merge: 'allow', ship: 'allow', deploy: 'sometimes' })).toEqual({
      post: 'ask',
      merge: 'allow',
    });
    expect(normalizeOutboundPolicies({ post: 'ask' }, { dropAsk: true })).toBeUndefined();
  });

  it('applies the all-projects default where no project sets the kind', async () => {
    const mod = await import('./app-settings.js');
    const saved = mod.updateDefaultsSettings({ outbound: { image: 'allow' } });
    expect(saved.defaults.outbound).toEqual({ image: 'allow' });
    expect(mod.resolveProjectOutboundPolicy('image', '/repo/app')).toBe('allow');
    expect(mod.resolveProjectOutboundPolicy('image', null)).toBe('allow');
    expect(mod.resolveProjectOutboundPolicy('merge', '/repo/app')).toBe('ask');

    // A project's own Ask holds under the global Allow; a reset returns to it.
    mod.updateProjectProfileSettings('/repo/app', { outbound: { image: 'ask' } });
    expect(mod.loadAppSettings().projects['/repo/app']).toEqual({ outbound: { image: 'ask' } });
    expect(mod.resolveProjectOutboundPolicy('image', '/repo/app')).toBe('ask');
    expect(mod.resolveProjectOutboundPolicy('image', '/repo/other')).toBe('allow');
    mod.updateProjectProfileSettings('/repo/app', { outbound: { image: null } });
    expect(mod.resolveProjectOutboundPolicy('image', '/repo/app')).toBe('allow');

    // Ask for all projects is the fallback: not written, same as a reset.
    expect(mod.updateDefaultsSettings({ outbound: { image: 'ask' } }).defaults.outbound).toBeUndefined();
    expect(mod.resolveProjectOutboundPolicy('image', '/repo/app')).toBe('ask');
  });

  it('a nested repo follows its parent for each kind it does not set', async () => {
    const mod = await import('./app-settings.js');
    mod.updateDefaultsSettings({ outbound: { post: 'allow' } });
    mod.updateProjectProfileSettings('/repo/mono', { outbound: { merge: 'allow', post: 'never' } });
    mod.updateProjectProfileSettings('/repo/mono/web', { notes: 'web', outbound: { image: 'never' } });
    expect(mod.resolveProjectOutboundPolicy('image', '/repo/mono/web')).toBe('never');
    expect(mod.resolveProjectOutboundPolicy('merge', '/repo/mono/web')).toBe('allow');
    expect(mod.resolveProjectOutboundPolicy('post', '/repo/mono/web')).toBe('never');
    expect(mod.resolveProjectOutboundPolicy('post', '/repo/solo')).toBe('allow');
  });

  it('keeps notes and review label when the post setting changes', async () => {
    const mod = await import('./app-settings.js');
    mod.updateProjectProfileSettings('/repo/app', { notes: 'team context', reviewLabel: 'eng-review' });
    mod.updateProjectProfileSettings('/repo/app', { outbound: { post: 'allow' } });
    expect(mod.loadAppSettings().projects['/repo/app']).toEqual({
      notes: 'team context',
      reviewLabel: 'eng-review',
      outbound: { post: 'allow' },
    });
  });
});

describe('post answers', () => {
  it('reads the answer line, not an arrow inside the post text', () => {
    const text = 'Settings → Projects → Posting to X now asks first.\n→ Post is the only way out.';
    expect(postDraftAnswer(askFor(text), answer(text, 'Post'))).toBe('approved');
    expect(postDraftAnswer(askFor(text), answer(text, "Don't post"))).toBe('declined');
    const dir = mkdtempSync(join(tmpdir(), 'sb-drafts-arrow-'));
    const path = postDraftsPath(dir);
    mkdirSync(join(dir, '.sideboard'), { recursive: true });
    try {
      writeFileSync(
        path,
        JSON.stringify({
          drafts: { d: { id: 'd', pr: 1, repo: 'r', text, worktreePath: dir, status: 'pending', createdAt: '2026-12-11T00:00:00Z' } },
        }),
      );
      expect(recordOutboundDraftAnswer(askFor(text), answer(text, 'Post'), dir, { home: dir })?.status).toBe('approved');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads Post and Don’t post only from a post-draft ask', () => {
    const text = 'Posting to X now asks first.';
    expect(isPostDraftAsk(askFor(text))).toBe(true);
    expect(postDraftAnswer(askFor(text), answer(text, 'Post'))).toBe('approved');
    expect(postDraftAnswer(askFor(text), answer(text, "Don't post"))).toBe('declined');
    expect(postDraftAnswer(askFor(text), 'Post')).toBe('approved');
    expect(postDraftAnswer(askFor(text), 'post it but shorter')).toBeNull();
    const other = [{ ...askFor(text)[0]!, header: 'Deploy' }];
    expect(postDraftAnswer(other, answer(text, 'Post'))).toBeNull();
  });

  it('records the answer on the pending draft with that exact text', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-drafts-'));
    const path = postDraftsPath(dir);
    mkdirSync(join(dir, '.sideboard'), { recursive: true });
    try {
      const text = 'Posting to X now asks first.';
      const id = 'draft-12';
      writeFileSync(
        path,
        JSON.stringify({
          drafts: {
            [id]: { id, pr: 12, repo: 'r', text, worktreePath: dir, status: 'pending', createdAt: '2026-12-11T00:00:00Z' },
          },
        }),
      );
      expect(findPendingPostDraft(text, dir, path)?.id).toBe(id);
      expect(recordOutboundDraftAnswer(askFor('Some other text'), answer('Some other text', 'Post'), dir, { home: dir })).toBeNull();
      expect(readPostDrafts(path).drafts[id]?.status).toBe('pending');
      expect(recordOutboundDraftAnswer(askFor(text), answer(text, 'Post'), dir, { home: dir })?.status).toBe('approved');
      expect(readPostDrafts(path).drafts[id]?.status).toBe('approved');
      expect(findPendingPostDraft(text, dir, path)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** The skill script and core share the settings file and the draft file. Never posts: --dry-run. */
describe('post.mjs follows the setting', () => {
  let home = '';
  let project = '';

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'sb-post-mjs-'));
    project = join(home, 'project');
    mkdirSync(join(home, 'app'), { recursive: true });
    mkdirSync(project, { recursive: true });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function setPolicy(policy: string | null) {
    const projects = policy ? { [project]: { outbound: { post: policy } } } : {};
    writeFileSync(join(home, 'app', 'settings.json'), JSON.stringify({ projects }));
  }

  function run(...args: string[]) {
    const out = spawnSync(process.execPath, [POST_MJS, ...args, '--project', project], {
      cwd: project,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: home,
        SIDEBOARD_APP_DATA: join(home, 'app'),
      },
    });
    const line = out.stdout.trim().split('\n').pop() ?? '';
    return { code: out.status, json: line ? JSON.parse(line) : null, stderr: out.stderr };
  }

  it('ask: drafts, waits, then posts only after Post', () => {
    setPolicy(null);
    const text = 'Posting to X now asks first. #ADE #CodingAgents';
    const drafted = run('draft', '--pr', '41', '--text', text);
    expect(drafted.code).toBe(0);
    expect(drafted.json.policy).toBe('ask');
    expect(readPostDrafts(postDraftsPath(home)).drafts[drafted.json.draft]?.status).toBe('pending');
    const questions = drafted.json.askUser.questions;
    expect(isPostDraftAsk(questions)).toBe(true);
    expect(questions[0].question).toBe(text);

    const waiting = run('post', '--pr', '41', '--text', text, '--dry-run');
    expect(waiting.code).toBe(5);
    expect(waiting.stderr).toMatch(/Waiting for Post/);

    expect(recordOutboundDraftAnswer(questions, answer(text, 'Post'), project, { home })?.status).toBe('approved');
    const posted = run('post', '--pr', '41', '--text', text, '--dry-run');
    expect(posted.code).toBe(0);
    expect(posted.json).toMatchObject({ dryRun: true, wouldPost: text, policy: 'ask' });

    // An edited text is a different draft: still waits.
    const edited = run('post', '--pr', '41', '--text', `${text} Now.`, '--dry-run');
    expect(edited.code).toBe(5);
  });

  it("ask: Don't post records a skip", () => {
    setPolicy(null);
    const text = 'A note nobody wants.';
    const drafted = run('draft', '--pr', '42', '--text', text);
    recordOutboundDraftAnswer(drafted.json.askUser.questions, answer(text, "Don't post"), project, { home });
    const out = run('post', '--pr', '42', '--text', text);
    expect(out.code).toBe(0);
    expect(out.json).toMatchObject({ action: 'skipped' });
    const ledger = JSON.parse(readFileSync(join(home, '.sideboard', 'x-announced.json'), 'utf8'));
    expect(ledger.prs['42'].action).toBe('skipped');
  });

  it('allow posts without a draft', () => {
    setPolicy('allow');
    const out = run('post', '--pr', '43', '--text', 'Allowed.', '--dry-run');
    expect(out.code).toBe(0);
    expect(out.json).toMatchObject({ dryRun: true, wouldPost: 'Allowed.', policy: 'allow' });
  });

  it('never records a skip and does not draft', () => {
    setPolicy('never');
    const out = run('draft', '--pr', '44', '--text', 'Never.');
    expect(out.json).toMatchObject({ policy: 'never', action: 'skipped' });
    expect(Object.keys(readPostDrafts(postDraftsPath(home)).drafts)).toHaveLength(0);
    const ledger = JSON.parse(readFileSync(join(home, '.sideboard', 'x-announced.json'), 'utf8'));
    expect(ledger.prs['44'].action).toBe('skipped');
  });
});

function imageAsk(caption: string) {
  return [
    {
      header: IMAGE.header,
      question: caption,
      multiSelect: false,
      options: [{ label: IMAGE.approve }, { label: IMAGE.decline }],
    },
  ];
}

function imageAnswer(caption: string, label: string): string {
  return formatPlanQuestionAnswers(imageAsk(caption), [{ questionIndex: 0, selected: [label] }]);
}

describe('image answers', () => {
  it('reads Upload and Don’t upload only from an image-draft ask', () => {
    const caption = 'Settings → Projects → Image uploads';
    expect(isImageDraftAsk(imageAsk(caption))).toBe(true);
    expect(isPostDraftAsk(imageAsk(caption))).toBe(false);
    expect(outboundDraftAnswer(imageAsk(caption), imageAnswer(caption, 'Upload'))).toEqual({
      kind: 'image',
      answer: 'approved',
    });
    expect(outboundDraftAnswer(imageAsk(caption), imageAnswer(caption, "Don't upload"))?.answer).toBe('declined');
    expect(outboundDraftAnswer(imageAsk(caption), 'Don’t upload')?.answer).toBe('declined');
    // A post's button is not an answer to an image, and the reverse.
    expect(outboundDraftAnswer(imageAsk(caption), 'Post')).toBeNull();
    expect(outboundDraftAnswer(askFor(caption), 'Upload')).toBeNull();
    expect(postDraftAnswer(imageAsk(caption), 'Upload')).toBeNull();
  });

  it('records the answer on the pending image draft with that caption only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-image-drafts-'));
    const path = outboundDraftsPath('image', dir);
    mkdirSync(join(dir, '.sideboard'), { recursive: true });
    try {
      const caption = 'The new Settings card';
      writeFileSync(
        path,
        JSON.stringify({
          drafts: {
            i: {
              id: 'i',
              pr: 3,
              repo: 'r',
              caption,
              images: [],
              worktreePath: dir,
              status: 'pending',
              createdAt: '2026-12-11T00:00:00Z',
            },
          },
        }),
      );
      // Same text on a post ask does not touch the image draft.
      expect(recordOutboundDraftAnswer(askFor(caption), answer(caption, 'Post'), dir, { home: dir })).toBeNull();
      expect(readOutboundDrafts('image', path).drafts.i?.status).toBe('pending');
      expect(recordOutboundDraftAnswer(imageAsk(caption), imageAnswer(caption, 'Upload'), dir, { home: dir })?.status).toBe(
        'approved',
      );
      expect(findPendingOutboundDraft('image', caption, dir, path)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('drafts are scoped to the chat that asked', () => {
  it.each(['post', 'image'] as const)('an answer in one worktree never approves the same %s text in another', (kind) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'sb-draft-scope-')));
    const wtA = join(home, 'wt-a');
    const wtB = join(home, 'wt-b');
    mkdirSync(wtA, { recursive: true });
    mkdirSync(wtB, { recursive: true });
    mkdirSync(join(home, '.sideboard'), { recursive: true });
    const path = outboundDraftsPath(kind, home);
    const text = 'Fixed it.';
    const base = { pr: 1, repo: 'r', status: 'pending', createdAt: '2026-12-11T00:00:00Z' };
    const body = kind === 'post' ? { text } : { caption: text, images: [] };
    try {
      // B drafted later, so a caption-only match would pick B's.
      writeFileSync(
        path,
        JSON.stringify({
          drafts: {
            a: { id: 'a', ...base, ...body, worktreePath: wtA },
            b: { id: 'b', ...base, ...body, worktreePath: `${wtB}/`, createdAt: '2026-12-11T00:05:00Z' },
          },
        }),
      );
      const ask = OUTBOUND_DRAFT_ASKS[kind];
      const q = [{ header: ask.header, question: text, options: [{ label: ask.approve }, { label: ask.decline }] }];
      const reply = formatPlanQuestionAnswers(q, [{ questionIndex: 0, selected: [ask.approve] }]);

      // No worktree: nothing is approved.
      expect(recordOutboundDraftAnswer(q, reply, null, { home })).toBeNull();
      expect(findPendingOutboundDraft(kind, text, wtA, path)?.id).toBe('a');
      expect(findPendingOutboundDraft(kind, text, wtB, path)?.id).toBe('b');
      expect(findPendingOutboundDraft(kind, text, join(home, 'wt-c'), path)).toBeNull();

      expect(recordOutboundDraftAnswer(q, reply, wtA, { home })?.id).toBe('a');
      const drafts = readOutboundDrafts(kind, path).drafts;
      expect(drafts.a?.status).toBe('approved');
      expect(drafts.b?.status).toBe('pending');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

/** The image gate, run against core's settings and draft files. Never uploads: --dry-run, and no git remote. */
describe('upload.mjs follows the setting', () => {
  let home = '';
  let project = '';
  const shot = '.context/cli/shot.png';

  beforeEach(() => {
    // Real path: the script resolves the cwd, and /var is /private/var on macOS.
    home = realpathSync(mkdtempSync(join(tmpdir(), 'sb-upload-mjs-')));
    project = join(home, 'project');
    mkdirSync(join(home, 'app'), { recursive: true });
    mkdirSync(join(project, '.context', 'cli'), { recursive: true });
    writeFileSync(join(project, shot), 'png bytes one');
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function setPolicy(policy: string | null, allProjects?: string) {
    const projects = policy ? { [project]: { outbound: { image: policy } } } : {};
    const defaults = allProjects ? { outbound: { image: allProjects } } : {};
    writeFileSync(join(home, 'app', 'settings.json'), JSON.stringify({ projects, defaults }));
  }

  function run(...args: string[]) {
    const out = spawnSync(process.execPath, [UPLOAD_MJS, ...args, '--repo', 'acme/app', '--project', project], {
      cwd: project,
      encoding: 'utf8',
      // No `gh` on PATH: a gate bug would fail loudly instead of uploading.
      env: { PATH: '/usr/bin:/bin', HOME: home, SIDEBOARD_APP_DATA: join(home, 'app') },
    });
    const line = out.stdout.trim().split('\n').pop() ?? '';
    return { code: out.status, json: line ? JSON.parse(line) : null, stderr: out.stderr };
  }

  const imagesPath = () => outboundDraftsPath('image', home);

  it('ask: drafts, waits, then uploads only after Upload', () => {
    setPolicy(null);
    const caption = 'Settings → Projects shows Image uploads.';
    const drafted = run('draft', '--pr', '51', '--caption', caption, '--image', shot);
    expect(drafted.code).toBe(0);
    expect(drafted.json.policy).toBe('ask');
    const questions = drafted.json.askUser.questions;
    expect(isImageDraftAsk(questions)).toBe(true);
    expect(questions[0].question).toBe(caption);
    const stored = readOutboundDrafts('image', imagesPath()).drafts[drafted.json.draft];
    expect(stored?.status).toBe('pending');
    expect(stored?.images.map((i) => i.path)).toEqual([join(project, shot)]);

    const waiting = run('upload', '--pr', '51', '--caption', caption, '--image', shot, '--dry-run');
    expect(waiting.code).toBe(5);
    expect(waiting.stderr).toMatch(/Waiting for Upload/);
    expect(run('check', '--pr', '51', '--caption', caption, '--image', shot).code).toBe(5);

    expect(recordOutboundDraftAnswer(questions, imageAnswer(caption, 'Upload'), project, { home })?.status).toBe('approved');
    const uploaded = run('upload', '--pr', '51', '--caption', caption, '--image', shot, '--dry-run');
    expect(uploaded.code).toBe(0);
    expect(uploaded.json).toMatchObject({ dryRun: true, policy: 'ask', repo: 'acme/app', wouldUpload: [join(project, shot)] });
    expect(run('check', '--pr', '51', '--caption', caption, '--image', shot).json.action).toBe('send');

    // A re-cropped image is a different draft: still waits.
    writeFileSync(join(project, shot), 'png bytes two');
    expect(run('upload', '--pr', '51', '--caption', caption, '--image', shot, '--dry-run').code).toBe(5);
  });

  it("ask: Don't upload skips", () => {
    setPolicy(null);
    const caption = 'An image nobody wants.';
    const drafted = run('draft', '--pr', '52', '--caption', caption, '--image', shot);
    recordOutboundDraftAnswer(drafted.json.askUser.questions, imageAnswer(caption, "Don't upload"), project, { home });
    const out = run('upload', '--pr', '52', '--caption', caption, '--image', shot);
    expect(out.code).toBe(0);
    expect(out.json).toMatchObject({ action: 'skipped' });
    expect(readOutboundDrafts('image', imagesPath()).drafts[drafted.json.draft]?.status).toBe('skipped');
  });

  it('skip leaves the same PR number in another repo alone', () => {
    setPolicy(null);
    const drafted = run('draft', '--pr', '56', '--caption', 'Ours.', '--image', shot);
    const file = readOutboundDrafts('image', imagesPath());
    const ours = file.drafts[drafted.json.draft]!;
    file.drafts.theirs = { ...ours, id: 'theirs', repo: 'other/app' };
    writeFileSync(imagesPath(), JSON.stringify(file));
    expect(run('skip', '--pr', '56', '--reason', 'person declined').json).toMatchObject({ repo: 'acme/app' });
    const after = readOutboundDrafts('image', imagesPath()).drafts;
    expect(after[drafted.json.draft]?.status).toBe('skipped');
    expect(after.theirs?.status).toBe('pending');
  });

  it('allow uploads without a draft', () => {
    setPolicy('allow');
    const out = run('upload', '--pr', '53', '--caption', 'Allowed.', '--image', shot, '--dry-run');
    expect(out.code).toBe(0);
    expect(out.json).toMatchObject({ dryRun: true, policy: 'allow', wouldUpload: [join(project, shot)] });
  });

  it('follows an all-projects Allow, and a project Ask holds under it', () => {
    setPolicy(null, 'allow');
    const allowed = run('upload', '--pr', '56', '--caption', 'All projects.', '--image', shot, '--dry-run');
    expect(allowed.code).toBe(0);
    expect(allowed.json).toMatchObject({ dryRun: true, policy: 'allow' });
    setPolicy('ask', 'allow');
    const waiting = run('upload', '--pr', '56', '--caption', 'All projects.', '--image', shot, '--dry-run');
    expect(waiting.code).toBe(5);
  });

  it('never skips and does not draft', () => {
    setPolicy('never');
    expect(run('draft', '--pr', '54', '--caption', 'Never.', '--image', shot).json).toMatchObject({
      policy: 'never',
      action: 'skipped',
    });
    expect(run('upload', '--pr', '54', '--caption', 'Never.', '--image', shot).json).toMatchObject({ action: 'skipped' });
    expect(Object.keys(readOutboundDrafts('image', imagesPath()).drafts)).toHaveLength(0);
  });

  it('refuses an image outside the checkout, so the row always shows the file', () => {
    setPolicy('allow');
    writeFileSync(join(home, 'outside.png'), 'x');
    const out = run('upload', '--pr', '55', '--caption', 'Outside.', '--image', join(home, 'outside.png'), '--dry-run');
    expect(out.code).toBe(1);
    expect(out.stderr).toMatch(/outside this checkout/);
  });
});

/** A real RGBA PNG, one color, with an optional `w×h` block of another at the top left. */
function png(width: number, height: number, rgb: number[], block?: { w: number; h: number; rgb: number[] }): Buffer {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = block && x < block.w && y < block.h ? block.rgb : rgb;
      raw.set([...c, 255], y * (width * 4 + 1) + 1 + x * 4);
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** `upload.mjs evidence`: each computer_use pair through the image gate. Never uploads: --dry-run, no `gh`. */
describe('upload.mjs evidence follows the setting', () => {
  let home = '';
  let project = '';
  const grey = [30, 30, 30];
  const badge = { w: 40, h: 12, rgb: [0, 120, 255] };
  /** An after shows a new badge unless `same`; a before never does. */
  const shot = (name: string, same = false) =>
    writeFileSync(join(project, '.context', 'evidence', name), png(400, 300, grey, name.endsWith('after.png') && !same ? badge : undefined));

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'sb-evidence-mjs-')));
    project = join(home, 'project');
    mkdirSync(join(home, 'app'), { recursive: true });
    mkdirSync(join(project, '.context', 'evidence'), { recursive: true });
    shot('1765400000000-review-tab-before.png');
    shot('1765400001000-review-tab-after.png');
    shot('1765400002000-proof-tab-before.png');
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function setPolicy(policy: string | null) {
    const projects = policy ? { [project]: { outbound: { image: policy } } } : {};
    writeFileSync(join(home, 'app', 'settings.json'), JSON.stringify({ projects }));
  }

  function run(...args: string[]) {
    const argv = [UPLOAD_MJS, 'evidence', '--pr', '61', ...args, '--repo', 'acme/app', '--project', project];
    const out = spawnSync(process.execPath, argv, {
      cwd: project,
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: home, SIDEBOARD_APP_DATA: join(home, 'app') },
    });
    const line = out.stdout.trim().split('\n').pop() ?? '';
    return { code: out.status, json: line ? JSON.parse(line) : null, stderr: out.stderr };
  }

  const imagesPath = () => outboundDraftsPath('image', home);

  it('ask: drafts each complete pair with both images, uploads nothing, and skips a pair missing a side', async () => {
    setPolicy(null);
    const out = run('--dry-run');
    expect(out.code).toBe(0);
    expect(out.json.policy).toBe('ask');
    expect(out.json.wouldUpload).toEqual([]);
    // Same pairs as the Proof tab: one complete, one with only a before.
    const core = await listEvidencePairs(project, Infinity);
    expect(core.filter((p) => p.before && p.after).map((p) => p.label)).toEqual(['review-tab']);
    expect(out.json.skipped).toEqual([{ label: 'proof-tab', reason: expect.stringMatching(/No after\. Capture evidence after with label proof-tab/) }]);

    const [ask] = out.json.asks;
    expect(ask).toMatchObject({ label: 'review-tab', caption: 'Review tab: before and after', status: 'pending' });
    expect(isImageDraftAsk(ask.askUser.questions)).toBe(true);
    expect(ask.askUser.questions[0].question).toBe(ask.caption);
    // The Needs you row reads both files from the worktree, before then after.
    expect(outboundDraftView('image', ask.caption, project, imagesPath())?.images).toEqual([
      { path: '.context/evidence/1765400000000-review-tab-before.png' },
      { path: '.context/evidence/1765400001000-review-tab-after.png' },
    ]);

    // Upload approves that pair only; a run after it would upload both images.
    expect(recordOutboundDraftAnswer(ask.askUser.questions, imageAnswer(ask.caption, 'Upload'), project, { home })?.status).toBe('approved');
    const approved = run('--dry-run', '--label', 'Review tab');
    expect(approved.json.asks).toBeUndefined();
    expect(approved.json.wouldUpload).toEqual([
      expect.objectContaining({ label: 'review-tab', draft: ask.draft, wouldUpload: ask.images }),
    ]);

    // A retaken after is a new draft: it asks again.
    writeFileSync(join(project, '.context/evidence/1765400003000-review-tab-after.png'), png(400, 300, grey, { ...badge, w: 60 }));
    const retaken = run('--dry-run', '--label', 'review-tab');
    expect(retaken.json.asks[0].draft).not.toBe(ask.draft);
  });

  it("ask: Don't upload skips that pair", () => {
    setPolicy(null);
    const [ask] = run().json.asks;
    recordOutboundDraftAnswer(ask.askUser.questions, imageAnswer(ask.caption, "Don't upload"), project, { home });
    const out = run('--label', 'review-tab');
    expect(out.json.skipped).toEqual([expect.objectContaining({ label: 'review-tab', reason: expect.stringMatching(/Don't upload/) })]);
    expect(readOutboundDrafts('image', imagesPath()).drafts[ask.draft]?.status).toBe('skipped');
  });

  it('allow uploads each complete pair without a draft', () => {
    setPolicy('allow');
    const out = run('--dry-run');
    expect(out.json.wouldUpload.map((p: { label: string }) => p.label)).toEqual(['review-tab']);
    expect(Object.keys(readOutboundDrafts('image', imagesPath()).drafts)).toHaveLength(0);
  });

  it('skips a pair whose after looks the same as its before: no UI change', () => {
    setPolicy('allow');
    shot('1765400004000-proof-tab-after.png', true);
    const out = run('--dry-run', '--label', 'proof-tab');
    expect(out.json.wouldUpload).toEqual([]);
    expect(out.json.skipped).toEqual([{ label: 'proof-tab', reason: expect.stringMatching(/looks the same as its before: no UI change/) }]);
  });

  it('never does nothing and says so', () => {
    setPolicy('never');
    const out = run('--dry-run');
    expect(out.code).toBe(0);
    expect(out.json).toMatchObject({ policy: 'never', action: 'skipped', reason: expect.stringMatching(/Never/) });
    expect(Object.keys(readOutboundDrafts('image', imagesPath()).drafts)).toHaveLength(0);
  });

  it('refuses a folder outside .context/evidence and .context/cli, and a link out of it', () => {
    setPolicy('allow');
    mkdirSync(join(project, 'shots'), { recursive: true });
    expect(run('--dir', 'shots', '--dry-run')).toMatchObject({ code: 1, stderr: expect.stringMatching(/not under \.context\/evidence/) });
    expect(run('--dir', join(home, 'project', '..'), '--dry-run').code).toBe(1);
    mkdirSync(join(project, '.context', 'cli'), { recursive: true });
    symlinkSync(join(project, 'shots'), join(project, '.context', 'cli', 'linked'));
    expect(run('--dir', '.context/cli/linked', '--dry-run')).toMatchObject({ code: 1, stderr: expect.stringMatching(/points outside/) });
  });
});

describe('PR and issue comments follow the post setting', () => {
  const COMMENT = OUTBOUND_DRAFT_ASKS.comment;
  const body = 'Fixed in 0.1.387: the Needs you row → Post now waits.';
  const gh: CommentInput = { service: 'github', target: 'acme/app#12', pr: 12, repo: 'acme/app', body: `  ${body}\n` };
  let home = '';
  let wt = '';

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'sb-comment-')));
    wt = join(home, 'wt');
    mkdirSync(wt, { recursive: true });
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const gate = (policy: 'ask' | 'allow' | 'never', comment = gh, worktreePath: string | null = wt) =>
    commentGate({ policy, comment, worktreePath, home });
  const reply = (q: PostDraftAskQuestion[], label: string) =>
    formatPlanQuestionAnswers(q, [{ questionIndex: 0, selected: [label] }]);
  const asked = (comment = gh) => {
    const got = gate('ask', comment);
    if (got.action !== 'ask') throw new Error(`expected ask, got ${got.action}`);
    return got;
  };
  const drafts = () => readOutboundDrafts('comment', outboundDraftsPath('comment', home)).drafts;

  it('allow sends, and never refuses with the reason, without a draft', () => {
    expect(gate('allow')).toMatchObject({ action: 'send' });
    expect(gate('never')).toMatchObject({ action: 'refuse', reason: expect.stringMatching(/set to Never for this project/) });
    expect(drafts()).toEqual({});
  });

  it('ask drafts the exact text and target, and sends only after Post, once', () => {
    const first = asked();
    const q = first.askUser.questions;
    expect(q[0]).toMatchObject({ header: COMMENT.header, question: body });
    expect(q[0]!.options.map((o) => o.label)).toEqual([COMMENT.approve, COMMENT.decline]);
    expect(q[0]!.options[0]!.description).toBe(`Posts this comment on acme/app#12 on GitHub as you (draft ${first.draft}).`);
    expect(outboundDraftAskKind(q)).toBe('comment');
    expect(outboundDraftLookup('comment', q)).toBe(first.draft);
    // A comment ask is not a post to X, though both buttons say Post.
    expect(outboundDraftAnswer(q, reply(q, 'Post'))).toEqual({ kind: 'comment', answer: 'approved' });

    // The Needs you row reads it by id, from this worktree only.
    const path = outboundDraftsPath('comment', home);
    expect(outboundDraftView('comment', first.draft, wt, path)).toMatchObject({
      pr: 12,
      repo: 'acme/app',
      comment: { service: 'github', target: 'acme/app#12' },
    });
    expect(outboundDraftView('comment', first.draft, join(home, 'other'), path)).toBeNull();
    expect(outboundDraftView('comment', body, wt, path)).toBeNull();

    // A retry before the answer asks again without a second draft.
    expect(asked().draft).toBe(first.draft);
    expect(Object.keys(drafts())).toHaveLength(1);

    expect(recordOutboundDraftAnswer(q, reply(q, COMMENT.approve), wt, { home })?.status).toBe('approved');
    expect(gate('ask')).toMatchObject({ action: 'send', draft: first.draft });
    expect(drafts()[first.draft]?.status).toBe('sending');
    // A second call while the first is sending does not send.
    expect(gate('ask')).toMatchObject({ action: 'refuse', reason: expect.stringMatching(/Another call is sending/) });
    finishCommentSend(first.draft, true, home);
    expect(gate('ask')).toMatchObject({ action: 'refuse', reason: expect.stringMatching(/already posted/) });
  });

  it('a failed send returns the draft to approved, so one retry can send', () => {
    const first = asked();
    const q = first.askUser.questions;
    recordOutboundDraftAnswer(q, reply(q, COMMENT.approve), wt, { home });
    expect(gate('ask').action).toBe('send');
    finishCommentSend(first.draft, false, home);
    expect(drafts()[first.draft]?.status).toBe('approved');
    expect(gate('ask')).toMatchObject({ action: 'send', draft: first.draft });
  });

  it("ask: Don't post refuses", () => {
    const q = asked().askUser.questions;
    recordOutboundDraftAnswer(q, reply(q, COMMENT.decline), wt, { home });
    expect(gate('ask')).toMatchObject({ action: 'refuse', reason: expect.stringMatching(/Don't post/) });
  });

  it('the same text to two destinations: each answer approves only the draft its ask named', () => {
    const linear: CommentInput = { service: 'linear', target: 'ENG-7', body };
    const a = asked();
    const b = asked(linear);
    expect(a.draft).not.toBe(b.draft);
    expect(b.askUser.questions[0]!.options[0]!.description).toContain('ENG-7 on Linear');

    // Answer the GitHub ask even though the Linear draft is newer.
    const qa = a.askUser.questions;
    expect(recordOutboundDraftAnswer(qa, reply(qa, COMMENT.approve), wt, { home })?.id).toBe(a.draft);
    expect(drafts()[a.draft]?.status).toBe('approved');
    expect(drafts()[b.draft]?.status).toBe('pending');
    expect(gate('ask', linear).action).toBe('ask');
  });

  it('an ask that no longer shows its draft approves nothing', () => {
    const a = asked();
    const b = asked({ service: 'linear', target: 'ENG-7', body });
    const swapped = a.askUser.questions.map((q) => ({ ...q, options: [b.askUser.questions[0]!.options[0]!, q.options[1]!] }));
    // The Post option names the Linear draft, so the GitHub target the row would show is not what approves.
    expect(recordOutboundDraftAnswer(swapped, reply(swapped, COMMENT.approve), wt, { home })?.id).toBe(b.draft);
    const edited = a.askUser.questions.map((q) => ({ ...q, question: `${body} (edited)` }));
    expect(recordOutboundDraftAnswer(edited, reply(edited, COMMENT.approve), wt, { home })).toBeNull();
    const noId = a.askUser.questions.map((q) => ({ ...q, options: [{ label: 'Post' }, { label: "Don't post" }] }));
    expect(recordOutboundDraftAnswer(noId, reply(noId, COMMENT.approve), wt, { home })).toBeNull();
    expect(drafts()[a.draft]?.status).toBe('pending');
  });

  it('ask in a chat with no worktree refuses and says to show the person the comment and target', () => {
    expect(gate('ask', gh, null)).toMatchObject({
      action: 'refuse',
      reason: expect.stringMatching(/no worktree.*Show the person the exact comment and where it goes \(acme\/app#12 on GitHub\)/),
    });
  });

  it('a quoted span the person typed does not post anything', () => {
    // There is no typed-comment shortcut: under ask every comment waits for Post.
    expect(gate('ask', { ...gh, body: 'X' }).action).toBe('ask');
  });
});

describe('outbound-gate.mjs resolves the dial like core', () => {
  it('matches resolveOutboundPolicy for every project, parent, and all-projects mix', async () => {
    const gate = (await import(pathToFileURL(GATE_MJS).href)) as {
      outboundPolicyFrom: (settings: unknown, projectPath: string, kind: string) => string;
    };
    const projectFixtures: Array<Record<string, { notes?: string; outbound?: Record<string, string> }>> = [
      {},
      { '/r/mono': { outbound: { merge: 'allow', post: 'never' } } },
      { '/r/mono': { outbound: { image: 'allow' } }, '/r/mono/web': { outbound: { image: 'ask' } } },
      { '/r/mono': { outbound: { post: 'allow' } }, '/r/mono/web': { notes: 'x' } },
      { '/r/mono': { outbound: { deploy: 'never' } }, '/r/mono/web': { outbound: { merge: 'never' } }, '/r/mono/web/app': {} },
      { '/r/mono/': { outbound: { image: 'bogus' } } },
    ];
    const defaultFixtures = [undefined, { image: 'allow' }, { merge: 'never', post: 'allow', deploy: 'allow' }];
    const paths = ['/r/mono', '/r/mono/', '/r/mono/web', '/r/mono/web/app', '/r/monorepo', '/r/other', ''];
    for (const projects of projectFixtures) {
      for (const outbound of defaultFixtures) {
        for (const path of paths) {
          for (const kind of OUTBOUND_KINDS) {
            const settings = { projects, defaults: outbound ? { outbound } : {} };
            const core = resolveOutboundPolicy(
              projects as Record<string, { outbound?: OutboundPolicies }>,
              outbound as OutboundPolicies | undefined,
              path,
              kind,
            ).policy;
            expect(gate.outboundPolicyFrom(settings, path, kind), `${JSON.stringify(settings)} ${path} ${kind}`).toBe(core);
          }
        }
      }
    }
  });
});

describe('strictestOutboundPolicy', () => {
  it('never wins, then ask; allow only when every setting allows', () => {
    expect(strictestOutboundPolicy(['allow', 'never'])).toBe('never');
    expect(strictestOutboundPolicy(['allow', 'ask'])).toBe('ask');
    expect(strictestOutboundPolicy(['allow', 'allow'])).toBe('allow');
    expect(strictestOutboundPolicy([])).toBe('ask');
  });
});
