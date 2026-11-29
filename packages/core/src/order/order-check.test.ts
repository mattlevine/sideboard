import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrCheckRun } from '../types/thread.js';
import {
  assertOrderStepChecks,
  normalizeOrderCheck,
  subjectPrSelector,
  summarizeCiGreen,
} from './order-check.js';
import type { OrderRow, OrderThreadSnapshot } from './order-model.js';

const { getPrCiChecks } = vi.hoisted(() => ({
  getPrCiChecks: vi.fn(),
}));

vi.mock('../git/worktree.js', async () => {
  const actual = await vi.importActual<typeof import('../git/worktree.js')>('../git/worktree.js');
  return { ...actual, getPrCiChecks };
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
