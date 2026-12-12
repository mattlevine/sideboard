import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatPlanQuestionAnswers } from '../plan/ask-user.js';
import {
  DEFAULT_OUTBOUND_POLICY,
  OUTBOUND_KINDS,
  isPostDraftAsk,
  normalizeOutboundPolicies,
  postDraftAnswer,
  POST_DRAFT_APPROVE,
  POST_DRAFT_DECLINE,
  POST_DRAFT_HEADER,
} from './outbound-autonomy.js';
import {
  findPendingPostDraft,
  postDraftsPath,
  readPostDrafts,
  recordPostDraftAnswer,
} from './post-drafts.js';

const POST_MJS = resolve(__dirname, '../../../../.claude/skills/announce-on-x/post.mjs');

function askFor(text: string) {
  return [
    {
      header: POST_DRAFT_HEADER,
      question: text,
      multiSelect: false,
      options: [{ label: POST_DRAFT_APPROVE }, { label: POST_DRAFT_DECLINE }],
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

    // Ask is the default, so it is not written; unknown kinds and values are dropped.
    expect(normalizeOutboundPolicies({ post: 'ask', merge: 'allow', ship: 'allow', deploy: 'sometimes' })).toEqual({
      merge: 'allow',
    });
    expect(normalizeOutboundPolicies({ post: 'ask' })).toBeUndefined();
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
    const path = join(dir, 'x-post-drafts.json');
    try {
      writeFileSync(
        path,
        JSON.stringify({
          drafts: { d: { id: 'd', pr: 1, repo: 'r', text, status: 'pending', createdAt: '2026-12-11T00:00:00Z' } },
        }),
      );
      expect(recordPostDraftAnswer(askFor(text), answer(text, 'Post'), { path })?.status).toBe('approved');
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
    const path = join(dir, 'x-post-drafts.json');
    try {
      const text = 'Posting to X now asks first.';
      const id = 'draft-12';
      writeFileSync(
        path,
        JSON.stringify({
          drafts: { [id]: { id, pr: 12, repo: 'r', text, status: 'pending', createdAt: '2026-12-11T00:00:00Z' } },
        }),
      );
      expect(findPendingPostDraft(text, path)?.id).toBe(id);
      expect(recordPostDraftAnswer(askFor('Some other text'), answer('Some other text', 'Post'), { path })).toBeNull();
      expect(readPostDrafts(path).drafts[id]?.status).toBe('pending');
      expect(recordPostDraftAnswer(askFor(text), answer(text, 'Post'), { path })?.status).toBe('approved');
      expect(readPostDrafts(path).drafts[id]?.status).toBe('approved');
      expect(findPendingPostDraft(text, path)).toBeNull();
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

    const draftsPath = postDraftsPath(home);
    expect(recordPostDraftAnswer(questions, answer(text, 'Post'), { path: draftsPath })?.status).toBe('approved');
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
    recordPostDraftAnswer(drafted.json.askUser.questions, answer(text, "Don't post"), {
      path: postDraftsPath(home),
    });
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
