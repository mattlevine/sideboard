import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REVIEW_TAB_TITLE } from '../review/review-write-gate.js';
import type { PrCheckRun } from '../types/thread.js';
import {
  assertOrderStepChecks,
  normalizeOrderCheck,
  orderHarnessKey,
  parseReviewTabOutcome,
  runOrderCommandCheck,
  subjectPrSelector,
  subjectReviewThreads,
  subjectWritingHarness,
  summarizeCiGreen,
  summarizeReviewTab,
} from './order-check.js';
import type { OrderRow, OrderThreadSnapshot } from './order-model.js';

const { getPrCiChecks, listThreads, readThread } = vi.hoisted(() => ({
  getPrCiChecks: vi.fn(),
  listThreads: vi.fn(() => []),
  readThread: vi.fn(() => null),
}));

vi.mock('../git/worktree.js', async () => {
  const actual = await vi.importActual<typeof import('../git/worktree.js')>('../git/worktree.js');
  return { ...actual, getPrCiChecks };
});

vi.mock('../store/thread-store.js', async () => {
  const actual = await vi.importActual<typeof import('../store/thread-store.js')>(
    '../store/thread-store.js',
  );
  return { ...actual, listThreads, readThread };
});

function thread(
  partial: Partial<OrderThreadSnapshot> & Pick<OrderThreadSnapshot, 'id'>,
): OrderThreadSnapshot {
  return {
    title: partial.title ?? 'Checkout',
    sourceType: partial.sourceType ?? 'branch',
    sourceRef: partial.sourceRef ?? 'matt/thing',
    repoPath: partial.repoPath ?? '/repos/sideboard',
    worktreePath: partial.worktreePath ?? `/wt/${partial.id}`,
    prUrl: partial.prUrl ?? null,
    prState: partial.prState ?? null,
    prTitle: partial.prTitle ?? null,
    status: partial.status ?? 'idle',
    ...partial,
  };
}

function ci(name: string, bucket: PrCheckRun['bucket'], state = bucket): PrCheckRun {
  return {
    name,
    state: String(state),
    bucket,
    startedAt: null,
    completedAt: null,
    link: null,
    description: null,
    workflow: null,
    kind: 'ci',
  };
}

function row(partial: Partial<OrderRow> & Pick<OrderRow, 'id' | 'subject'>): OrderRow {
  return {
    waitsOn: partial.waitsOn ?? { kind: 'pr', ref: '1' },
    gate: partial.gate ?? 'in-main',
    hold: partial.hold ?? 'start',
    note: partial.note ?? '',
    depth: partial.depth ?? 1,
    met: partial.met ?? true,
    marked: partial.marked ?? true,
    detail: partial.detail ?? 'marked',
    waitsOnLabel: partial.waitsOnLabel ?? 'API',
    subjectLabel: partial.subjectLabel ?? 'App',
    ...partial,
  };
}

describe('normalizeOrderCheck', () => {
  it('keeps a shell command as command kind', () => {
    expect(normalizeOrderCheck({ check: 'pnpm test' })).toEqual({
      check: 'pnpm test',
      checkKind: 'command',
    });
  });

  it('accepts ci-green as checkKind or sentinel check string', () => {
    expect(normalizeOrderCheck({ checkKind: 'ci-green' })).toEqual({ checkKind: 'ci-green' });
    expect(normalizeOrderCheck({ check: 'ci-green' })).toEqual({ checkKind: 'ci-green' });
    expect(normalizeOrderCheck({ checkKind: 'ci', check: 'ignored' })).toEqual({
      checkKind: 'ci-green',
    });
  });

  it('accepts review-tab as checkKind, sentinel, or named outcome', () => {
    expect(normalizeOrderCheck({ checkKind: 'review-tab' })).toEqual({ checkKind: 'review-tab' });
    expect(normalizeOrderCheck({ check: 'review-tab' })).toEqual({ checkKind: 'review-tab' });
    expect(normalizeOrderCheck({ checkKind: 'review', check: 'Approve with nits' })).toEqual({
      check: 'Approve with nits',
      checkKind: 'review-tab',
    });
  });

  it('keeps checkDifferentHarness only with review-tab', () => {
    expect(
      normalizeOrderCheck({ checkKind: 'review-tab', checkDifferentHarness: true }),
    ).toEqual({ checkKind: 'review-tab', checkDifferentHarness: true });
    expect(normalizeOrderCheck({ check: 'pnpm test', checkDifferentHarness: true })).toEqual({
      check: 'pnpm test',
      checkKind: 'command',
    });
  });
});

describe('summarizeCiGreen', () => {
  it('fails when checks are unavailable', () => {
    expect(summarizeCiGreen(null)).toEqual({ ok: false, reason: 'no PR checks available' });
  });

  it('fails on red or pending CI and passes when green', () => {
    expect(summarizeCiGreen([ci('Build', 'fail', 'FAILURE')])).toEqual({
      ok: false,
      reason: 'Build FAILURE',
    });
    expect(summarizeCiGreen([ci('Build', 'pending', 'IN_PROGRESS')])).toEqual({
      ok: false,
      reason: 'Build IN_PROGRESS',
    });
    expect(summarizeCiGreen([ci('Build', 'pass', 'SUCCESS'), ci('Lint', 'skipping')])).toEqual({
      ok: true,
    });
    expect(summarizeCiGreen([])).toEqual({ ok: true });
  });
});

describe('assertOrderStepChecks start-hold without checkout', () => {
  it('skips command checks when hold=start and the subject tree is missing', async () => {
    await assertOrderStepChecks(
      [
        row({
          id: 'e1',
          hold: 'start',
          subject: { kind: 'workspace', ref: '/missing/wt', label: 'App' },
          subjectLabel: 'App',
          checkKind: 'command',
          check: 'pnpm test',
        }),
      ],
      [],
      {
        runCommand: () => {
          throw new Error('should not run');
        },
      },
    );
  });

  it('still fails merge-hold command checks without a worktree', async () => {
    await expect(
      assertOrderStepChecks(
        [
          row({
            id: 'e1',
            hold: 'merge',
            subject: { kind: 'workspace', ref: '/missing/wt', label: 'App' },
            subjectLabel: 'App',
            checkKind: 'command',
            check: 'pnpm test',
          }),
        ],
        [],
      ),
    ).rejects.toThrow(/no subject worktree to run/);
  });
});

describe('assertOrderStepChecks ci-green', () => {
  it('resolves the subject PR number from a pr target or linked checkout', () => {
    expect(subjectPrSelector({ kind: 'pr', ref: '42' }, [])).toBe('42');
    const wt = thread({
      id: 't1',
      sourceType: 'pr',
      sourceRef: '9',
      worktreePath: '/tmp/does-not-need-to-exist-for-selector',
      prUrl: 'https://github.com/mattlevine/sideboard/pull/9',
    });
    expect(subjectPrSelector({ kind: 'workspace', ref: wt.id }, [wt])).toBe('9');
  });

  it('stops on failing CI and reports the check name', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'sb-ci-check-'));
    const fetchCi = vi.fn(async () => [ci('unit', 'fail', 'FAILURE')]);
    await expect(
      assertOrderStepChecks(
        [
          row({
            id: 'e1',
            subject: { kind: 'pr', ref: '12', repoPath: cwd, label: 'App' },
            subjectLabel: 'App',
            checkKind: 'ci-green',
          }),
        ],
        [],
        { fetchCi },
      ),
    ).rejects.toThrow(/Check failed for App: unit FAILURE/);
    expect(fetchCi).toHaveBeenCalledWith({ cwd, selector: '12' });
    rmSync(cwd, { recursive: true, force: true });
  });

  it('stops when CI is still pending', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'sb-ci-pend-'));
    await expect(
      assertOrderStepChecks(
        [
          row({
            id: 'e1',
            subject: { kind: 'pr', ref: '13', repoPath: cwd, label: 'App' },
            subjectLabel: 'App',
            checkKind: 'ci-green',
          }),
        ],
        [],
        { fetchCi: async () => [ci('unit', 'pending', 'QUEUED')] },
      ),
    ).rejects.toThrow(/Check failed for App: unit QUEUED/);
    rmSync(cwd, { recursive: true, force: true });
  });

  it('passes when CI is green and skips unmet gates', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'sb-ci-ok-'));
    const fetchCi = vi.fn(async () => [ci('unit', 'pass', 'SUCCESS')]);
    await assertOrderStepChecks(
      [
        row({
          id: 'e1',
          subject: { kind: 'pr', ref: '14', repoPath: cwd },
          checkKind: 'ci-green',
          met: false,
        }),
        row({
          id: 'e2',
          subject: { kind: 'pr', ref: '15', repoPath: cwd, label: 'App' },
          subjectLabel: 'App',
          checkKind: 'ci-green',
        }),
      ],
      [],
      { fetchCi },
    );
    expect(fetchCi).toHaveBeenCalledTimes(1);
    expect(fetchCi).toHaveBeenCalledWith({ cwd, selector: '15' });
    rmSync(cwd, { recursive: true, force: true });
  });
});

describe('execute_plan ci-green', () => {
  const prevData = process.env.SIDEBOARD_APP_DATA;
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-order-ci-'));
    process.env.SIDEBOARD_APP_DATA = dataDir;
    getPrCiChecks.mockReset();
    listThreads.mockReset();
    listThreads.mockReturnValue([]);
    readThread.mockReset();
    readThread.mockReturnValue(null);
  });

  afterEach(() => {
    if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prevData;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('stores ci-green and stops execute_plan when CI is red', async () => {
    getPrCiChecks.mockResolvedValue([ci('build', 'fail', 'FAILURE')]);
    const { setOrderPlan, setOrderDependency, satisfyOrderDependency, executeOrderPlan, getOrderPlan } =
      await import('./order.js');
    const wt = mkdtempSync(join(tmpdir(), 'sb-order-ci-wt-'));
    setOrderPlan({ title: 'CI gate', summary: 'Must be green.' });
    const edge = setOrderDependency({
      waitsOn: { kind: 'pr', ref: '90', label: 'API' },
      gate: 'in-main',
      subject: { kind: 'pr', ref: '91', repoPath: wt, label: 'App' },
      hold: 'start',
      checkKind: 'ci-green',
    }).edge;
    expect(edge.checkKind).toBe('ci-green');
    expect(edge.check).toBeUndefined();
    satisfyOrderDependency(edge.id, true);
    await expect(executeOrderPlan()).rejects.toThrow(/Check failed for PR #91 · App: build FAILURE/);
    expect(getOrderPlan()?.status).toBe('draft');
    expect(getPrCiChecks).toHaveBeenCalledWith(wt, '91');
    rmSync(wt, { recursive: true, force: true });
  });

  it('activates when subject CI is green', async () => {
    getPrCiChecks.mockResolvedValue([ci('build', 'pass', 'SUCCESS')]);
    const { setOrderPlan, setOrderDependency, satisfyOrderDependency, executeOrderPlan } =
      await import('./order.js');
    const wt = mkdtempSync(join(tmpdir(), 'sb-order-ci-ok-'));
    setOrderPlan({ title: 'CI gate', summary: 'Must be green.' });
    const edge = setOrderDependency({
      waitsOn: { kind: 'pr', ref: '92', label: 'API' },
      gate: 'in-main',
      subject: { kind: 'pr', ref: '93', repoPath: wt, label: 'App' },
      hold: 'merge',
      checkKind: 'ci-green',
    }).edge;
    satisfyOrderDependency(edge.id, true);
    const ran = await executeOrderPlan();
    expect(ran.plan.status).toBe('active');
    expect(ran.start.map((step) => step.label)).toEqual(expect.arrayContaining([expect.stringMatching(/App/)]));
    rmSync(wt, { recursive: true, force: true });
  });
});

describe('review-tab check', () => {
  it('parses Recommendation outcomes from Review chat text', () => {
    expect(parseReviewTabOutcome('## Recommendation\n\n**Approve** — ship it.')).toBe('approve');
    expect(parseReviewTabOutcome('## Recommendation\n**Approve with nits** — tiny polish.')).toBe(
      'approve-with-nits',
    );
    expect(parseReviewTabOutcome('## Recommendation\n**Request changes** — fix crash.')).toBe(
      'request-changes',
    );
    expect(parseReviewTabOutcome('still writing')).toBeNull();
  });

  it('uses the first Recommendation line, not a later Approve mention', () => {
    expect(
      parseReviewTabOutcome(
        '## Recommendation\n**Request changes** — crash.\n\nCould become Approve with nits later.',
      ),
    ).toBe('request-changes');
    expect(
      parseReviewTabOutcome(
        '## Recommendation\n**Approve with nits** — ok.\nAlso listed: Request changes, Approve.',
      ),
    ).toBe('approve-with-nits');
  });

  it('summarizes approving vs named vs missing Review signals', () => {
    expect(summarizeReviewTab(null)).toEqual({
      ok: false,
      reason: 'no Review tab on subject checkout',
    });
    expect(summarizeReviewTab({ text: '', chatLabel: 'Review' })).toEqual({
      ok: false,
      reason: 'Review has no recommendation yet',
    });
    expect(
      summarizeReviewTab({
        text: '## Recommendation\n**Request changes** — blockers.',
        chatLabel: 'Review',
      }),
    ).toEqual({ ok: false, reason: 'Review is Request changes' });
    expect(
      summarizeReviewTab({
        text: '## Recommendation\n**Approve with nits** — ok.',
        chatLabel: 'Review',
      }),
    ).toEqual({ ok: true });
    expect(
      summarizeReviewTab(
        {
          text: '## Recommendation\n**Approve with nits** — ok.',
          chatLabel: 'Review',
        },
        'Approve',
      ),
    ).toEqual({
      ok: false,
      reason: 'Review is Approve with nits (need Approve)',
    });
  });

  it('finds a Review sibling on the subject checkout', () => {
    const wt = '/wt/app';
    const impl = thread({ id: 'impl', worktreePath: wt, title: 'App' });
    const review = thread({
      id: 'rev',
      worktreePath: wt,
      title: REVIEW_TAB_TITLE,
    });
    const other = thread({ id: 'other', worktreePath: '/wt/other', title: REVIEW_TAB_TITLE });
    expect(subjectReviewThreads({ kind: 'workspace', ref: 'impl' }, [impl, review, other])).toEqual([
      review,
    ]);
  });

  it('stops assertOrderStepChecks when Review is not approved', async () => {
    await expect(
      assertOrderStepChecks(
        [
          row({
            id: 'e1',
            subject: { kind: 'workspace', ref: 'impl', label: 'App' },
            subjectLabel: 'App',
            checkKind: 'review-tab',
          }),
        ],
        [],
        {
          fetchReviewTab: async () => ({
            text: '## Recommendation\n**Request changes** — fix first.',
            chatLabel: 'Review',
          }),
        },
      ),
    ).rejects.toThrow(/Check failed for App: Review is Request changes/);
  });

  it('passes when Review approves and skips unmet gates', async () => {
    const fetchReviewTab = vi.fn(async () => ({
      text: '## Recommendation\n**Approve** — ready.',
      chatLabel: 'Review',
    }));
    await assertOrderStepChecks(
      [
        row({
          id: 'e1',
          subject: { kind: 'workspace', ref: 'a' },
          checkKind: 'review-tab',
          met: false,
        }),
        row({
          id: 'e2',
          subject: { kind: 'workspace', ref: 'b', label: 'App' },
          subjectLabel: 'App',
          checkKind: 'review-tab',
          check: 'Approve',
        }),
      ],
      [],
      { fetchReviewTab },
    );
    expect(fetchReviewTab).toHaveBeenCalledTimes(1);
  });

  it('resolves writer harness and requires a different Review harness', () => {
    const wt = '/wt/app';
    const writer = thread({ id: 'impl', worktreePath: wt, title: 'App', agent: 'cursor' });
    const review = thread({
      id: 'rev',
      worktreePath: wt,
      title: REVIEW_TAB_TITLE,
      agent: 'claude',
    });
    expect(subjectWritingHarness({ kind: 'workspace', ref: 'impl' }, [writer, review])).toBe(
      'cursor',
    );
    const newerFork = thread({
      id: 'fork',
      worktreePath: wt,
      title: 'App fork',
      agent: 'claude',
    });
    // Newest-first list: prefer the subject id / oldest writer, not the fork.
    expect(
      subjectWritingHarness({ kind: 'workspace', ref: 'impl' }, [newerFork, writer, review]),
    ).toBe('cursor');
    expect(orderHarnessKey({ agent: 'acp', acpHarness: 'antigravity' })).toBe('acp:antigravity');
    expect(
      summarizeReviewTab(
        { text: '## Recommendation\n**Approve** — ok.', chatLabel: 'Review', agent: 'cursor' },
        null,
        { differentHarness: true, writerHarness: 'cursor' },
      ),
    ).toEqual({ ok: false, reason: 'Review is same harness as writer (cursor)' });
    expect(
      summarizeReviewTab(
        { text: '## Recommendation\n**Approve** — ok.', chatLabel: 'Review', agent: 'claude' },
        null,
        { differentHarness: true, writerHarness: 'cursor' },
      ),
    ).toEqual({ ok: true });
  });

  it('stops when checkDifferentHarness and Review matches the writer', async () => {
    await expect(
      assertOrderStepChecks(
        [
          row({
            id: 'e1',
            subject: { kind: 'workspace', ref: 'impl', label: 'App' },
            subjectLabel: 'App',
            checkKind: 'review-tab',
            checkDifferentHarness: true,
          }),
        ],
        [thread({ id: 'impl', title: 'App', agent: 'cursor' })],
        {
          fetchReviewTab: async () => ({
            text: '## Recommendation\n**Approve** — ship.',
            chatLabel: 'Review',
            agent: 'cursor',
          }),
        },
      ),
    ).rejects.toThrow(/Check failed for App: Review is same harness as writer \(cursor\)/);
  });

  it('passes checkDifferentHarness when Review harness differs', async () => {
    await assertOrderStepChecks(
      [
        row({
          id: 'e1',
          subject: { kind: 'workspace', ref: 'impl', label: 'App' },
          subjectLabel: 'App',
          checkKind: 'review-tab',
          checkDifferentHarness: true,
        }),
      ],
      [thread({ id: 'impl', title: 'App', agent: 'cursor' })],
      {
        fetchReviewTab: async () => ({
          text: '## Recommendation\n**Approve** — ship.',
          chatLabel: 'Review',
          agent: 'claude',
        }),
      },
    );
  });
});

describe('execute_plan review-tab', () => {
  const prevData = process.env.SIDEBOARD_APP_DATA;
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-order-review-'));
    process.env.SIDEBOARD_APP_DATA = dataDir;
    listThreads.mockReset();
    listThreads.mockReturnValue([]);
    readThread.mockReset();
    readThread.mockReturnValue(null);
  });

  afterEach(() => {
    if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prevData;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('stores review-tab and stops execute_plan when Review requests changes', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'sb-order-review-wt-'));
    const impl = {
      id: 'impl-chat',
      title: 'App',
      sourceType: 'branch',
      sourceRef: 'matt/app',
      repoPath: '/repos/sideboard',
      worktreePath: wt,
      prUrl: null,
      prState: null,
      prTitle: null,
      status: 'idle',
      messages: [],
    };
    const review = {
      ...impl,
      id: 'review-chat',
      title: REVIEW_TAB_TITLE,
      messages: [
        {
          role: 'agent' as const,
          text: '## Recommendation\n\n**Request changes** — broken test.',
          ts: new Date().toISOString(),
        },
      ],
    };
    listThreads.mockReturnValue([impl, review]);
    readThread.mockImplementation((id: string) => (id === review.id ? review : impl));
    const { setOrderPlan, setOrderDependency, satisfyOrderDependency, executeOrderPlan, getOrderPlan } =
      await import('./order.js');
    setOrderPlan({ title: 'Review gate', summary: 'Need approve.' });
    const edge = setOrderDependency({
      waitsOn: { kind: 'pr', ref: '100', label: 'API' },
      gate: 'in-main',
      subject: { kind: 'workspace', ref: impl.id, label: 'App' },
      hold: 'start',
      checkKind: 'review-tab',
    }).edge;
    expect(edge.checkKind).toBe('review-tab');
    satisfyOrderDependency(edge.id, true);
    await expect(executeOrderPlan()).rejects.toThrow(
      /Check failed for App: Review is Request changes/,
    );
    expect(getOrderPlan()?.status).toBe('draft');
    rmSync(wt, { recursive: true, force: true });
  });

  it('activates when the Review tab approves', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'sb-order-review-ok-'));
    const impl = {
      id: 'impl-ok',
      title: 'App',
      sourceType: 'branch',
      sourceRef: 'matt/app',
      repoPath: '/repos/sideboard',
      worktreePath: wt,
      prUrl: null,
      prState: null,
      prTitle: null,
      status: 'idle',
      messages: [],
    };
    const review = {
      ...impl,
      id: 'review-ok',
      title: REVIEW_TAB_TITLE,
      messages: [
        {
          role: 'agent' as const,
          text: '## Recommendation\n\n**Approve** — ship it.',
          ts: new Date().toISOString(),
        },
      ],
    };
    listThreads.mockReturnValue([impl, review]);
    readThread.mockImplementation((id: string) => (id === review.id ? review : impl));
    const { setOrderPlan, setOrderDependency, satisfyOrderDependency, executeOrderPlan } =
      await import('./order.js');
    setOrderPlan({ title: 'Review gate', summary: 'Need approve.' });
    const edge = setOrderDependency({
      waitsOn: { kind: 'pr', ref: '101', label: 'API' },
      gate: 'in-main',
      subject: { kind: 'workspace', ref: impl.id, label: 'App' },
      hold: 'merge',
      checkKind: 'review-tab',
    }).edge;
    satisfyOrderDependency(edge.id, true);
    const ran = await executeOrderPlan();
    expect(ran.plan.status).toBe('active');
    expect(ran.start.map((step) => step.label)).toEqual(
      expect.arrayContaining([expect.stringMatching(/App/)]),
    );
    rmSync(wt, { recursive: true, force: true });
  });
});

describe('runOrderCommandCheck env', () => {
  const prev = { data: process.env.SIDEBOARD_APP_DATA, vault: process.env.SIDEBOARD_SECRET_VAULT };
  let root: string;

  afterEach(() => {
    process.env.SIDEBOARD_APP_DATA = prev.data;
    process.env.SIDEBOARD_SECRET_VAULT = prev.vault;
    if (prev.data === undefined) delete process.env.SIDEBOARD_APP_DATA;
    if (prev.vault === undefined) delete process.env.SIDEBOARD_SECRET_VAULT;
    rmSync(root, { recursive: true, force: true });
  });

  it("runs with shared keys and the subject worktree's project keys, not another project's", async () => {
    root = mkdtempSync(join(tmpdir(), 'sb-order-env-'));
    process.env.SIDEBOARD_APP_DATA = join(root, 'data');
    process.env.SIDEBOARD_SECRET_VAULT = 'plain';
    const [alpha, beta] = ['alpha', 'beta'].map((name) => join(root, name));
    for (const dir of [alpha!, beta!, join(root, 'data')]) mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(root, 'data', 'workspaces.json'),
      JSON.stringify([
        { path: alpha, name: 'alpha', addedAt: 'x' },
        { path: beta, name: 'beta', addedAt: 'x' },
      ]),
    );
    const { updateAppEnvironment } = await import('../store/app-settings.js');
    updateAppEnvironment({ SHARED_TEST: 's', ALPHA_TEST: 'a', BETA_TEST: 'b' });
    const command = '[ "$SHARED_TEST" = s ] && [ "$ALPHA_TEST" = a ] && [ -z "$BETA_TEST" ]';
    expect(runOrderCommandCheck({ command, cwd: alpha! })).toEqual({ ok: true });
    expect(runOrderCommandCheck({ command, cwd: beta! }).ok).toBe(false);
  });
});

