import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEmptyThread, writeThread } from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import {
  assertOrderSpendWithinLimit,
  orchestrationChatUsage,
  parseOrderSpendLimit,
  resolveSpendLimitField,
} from './order-spend.js';

describe('order spend limit', () => {
  it('parses positive spend fields and drops invalid ones', () => {
    expect(parseOrderSpendLimit({ spendLimitUsd: 1.5, tokenBudget: 10_000 })).toEqual({
      spendLimitUsd: 1.5,
      tokenBudget: 10_000,
    });
    expect(parseOrderSpendLimit({ spendLimitUsd: 0, tokenBudget: -1 })).toEqual({});
    expect(parseOrderSpendLimit({ spendLimitUsd: '1', tokenBudget: 3.9 })).toEqual({
      tokenBudget: 3,
    });
  });

  it('keeps, clears, or sets spend fields on set_plan input', () => {
    expect(resolveSpendLimitField('spendLimitUsd', undefined, 2)).toBe(2);
    expect(resolveSpendLimitField('spendLimitUsd', null, 2)).toBeUndefined();
    expect(resolveSpendLimitField('tokenBudget', 99.7, undefined, { integer: true })).toBe(99);
    expect(() => resolveSpendLimitField('spendLimitUsd', 0, undefined)).toThrow(/positive/);
  });

  it('allows execute when under the limit or when no limit is set', () => {
    expect(() => assertOrderSpendWithinLimit({}, { inputTokens: 10, outputTokens: 2, costUsd: 1 })).not.toThrow();
    expect(() =>
      assertOrderSpendWithinLimit(
        { spendLimitUsd: 2, tokenBudget: 100 },
        { inputTokens: 10, outputTokens: 2, costUsd: 1.5 },
      ),
    ).not.toThrow();
    expect(() =>
      assertOrderSpendWithinLimit({ spendLimitUsd: 1 }, { inputTokens: 1, outputTokens: 0 }),
    ).not.toThrow();
  });

  it('stops when recorded cost or tokens meet the plan limit', () => {
    expect(() =>
      assertOrderSpendWithinLimit(
        { spendLimitUsd: 1 },
        { inputTokens: 1, outputTokens: 0, costUsd: 1 },
      ),
    ).toThrow(/Spend limit reached: spend \$1\.00 meets or exceeds limit \$1\.00/);
    expect(() =>
      assertOrderSpendWithinLimit(
        { tokenBudget: 50 },
        { inputTokens: 40, outputTokens: 10 },
      ),
    ).toThrow(/tokens 50 meet or exceed budget 50/);
    expect(() =>
      assertOrderSpendWithinLimit(
        { spendLimitUsd: 0.5, tokenBudget: 10 },
        { inputTokens: 20, outputTokens: 0, costUsd: 0.8 },
      ),
    ).toThrow(/spend \$0\.80.*tokens 20/);
  });
});

describe('orchestrationChatUsage', () => {
  const prevData = process.env.SIDEBOARD_APP_DATA;
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-order-spend-'));
    process.env.SIDEBOARD_APP_DATA = dataDir;
  });

  afterEach(() => {
    if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prevData;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('sums the owner chat message usage', () => {
    const thread = createEmptyThread({
      title: 'Fleet',
      sourceType: 'orchestration',
      sourceRef: 'orch',
      branchName: 'orch/fleet',
      worktreePath: join(dataDir, 'global'),
      repoPath: GLOBAL_WORKSPACE_ID,
      agent: 'claude',
      messages: [
        {
          role: 'agent',
          text: 'one',
          ts: new Date().toISOString(),
          usage: { inputTokens: 10, outputTokens: 4, costUsd: 0.02 },
        },
        {
          role: 'agent',
          text: 'two',
          ts: new Date().toISOString(),
          usage: { inputTokens: 5, outputTokens: 1, costUsd: 0.01 },
        },
      ],
    });
    writeThread(thread);
    expect(orchestrationChatUsage(thread.id)).toEqual({
      inputTokens: 15,
      outputTokens: 5,
      costUsd: 0.03,
    });
    expect(orchestrationChatUsage('missing')).toBeNull();
  });

  it('includes compacted message usage', () => {
    const thread = createEmptyThread({
      title: 'Fleet',
      sourceType: 'orchestration',
      sourceRef: 'orch',
      branchName: 'orch/fleet',
      worktreePath: join(dataDir, 'global'),
      repoPath: GLOBAL_WORKSPACE_ID,
      agent: 'claude',
      messages: [
        {
          role: 'agent',
          text: 'recent',
          ts: new Date().toISOString(),
          usage: { inputTokens: 2, outputTokens: 1, costUsd: 0.01 },
        },
      ],
    });
    thread.compactedMessages = [
      {
        role: 'agent',
        text: 'older',
        ts: new Date().toISOString(),
        usage: { inputTokens: 20, outputTokens: 4, costUsd: 0.05 },
      },
    ];
    writeThread(thread);
    const usage = orchestrationChatUsage(thread.id);
    expect(usage?.inputTokens).toBe(22);
    expect(usage?.outputTokens).toBe(5);
    expect(usage?.costUsd).toBeCloseTo(0.06, 10);
  });
});

describe('execute_plan spend limit', () => {
  const prevData = process.env.SIDEBOARD_APP_DATA;
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-order-spend-exec-'));
    process.env.SIDEBOARD_APP_DATA = dataDir;
  });

  afterEach(() => {
    if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prevData;
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function store() {
    return import('./order.js');
  }

  it('stores spendLimitUsd and tokenBudget on the plan', async () => {
    const { setOrderPlan, getOrderPlan } = await store();
    const plan = setOrderPlan({
      title: 'Capped fleet',
      summary: 'Stop when spend hits the cap.',
      spendLimitUsd: 2.5,
      tokenBudget: 80_000,
      ownerThreadId: 'orch-spend',
    });
    expect(plan.spendLimitUsd).toBe(2.5);
    expect(plan.tokenBudget).toBe(80_000);
    expect(getOrderPlan('orch-spend')?.spendLimitUsd).toBe(2.5);
    setOrderPlan({
      title: 'Capped fleet',
      spendLimitUsd: null,
      tokenBudget: null,
      ownerThreadId: 'orch-spend',
    });
    expect(getOrderPlan('orch-spend')?.spendLimitUsd).toBeUndefined();
    expect(getOrderPlan('orch-spend')?.tokenBudget).toBeUndefined();
  });

  it('stops execute_plan when the orchestration chat is at its spend limit', async () => {
    const { setOrderPlan, setOrderDependency, executeOrderPlan, getOrderPlan } = await store();
    const orch = createEmptyThread({
      title: 'Fleet',
      sourceType: 'orchestration',
      sourceRef: 'orch',
      branchName: 'orch/fleet',
      worktreePath: join(dataDir, 'global'),
      repoPath: GLOBAL_WORKSPACE_ID,
      agent: 'claude',
      messages: [
        {
          role: 'agent',
          text: 'spent',
          ts: new Date().toISOString(),
          usage: { inputTokens: 100, outputTokens: 20, costUsd: 1.25 },
        },
      ],
    });
    writeThread(orch);
    setOrderPlan({
      title: 'Capped',
      summary: 'Over budget.',
      spendLimitUsd: 1,
      ownerThreadId: orch.id,
    });
    setOrderDependency({
      waitsOn: { kind: 'pr', ref: '90', label: 'API' },
      gate: 'in-main',
      subject: { kind: 'issue', ref: 'ENG-9', label: 'App' },
      hold: 'start',
      ownerThreadId: orch.id,
    });
    await expect(executeOrderPlan(orch.id)).rejects.toThrow(/Spend limit reached: spend \$1\.25/);
    expect(getOrderPlan(orch.id)?.status).toBe('draft');
  });

  it('stops execute_plan when continuing an active plan over the token budget', async () => {
    const { setOrderPlan, setOrderDependency, executeOrderPlan, getOrderPlan } = await store();
    const orch = createEmptyThread({
      title: 'Fleet',
      sourceType: 'orchestration',
      sourceRef: 'orch',
      branchName: 'orch/fleet',
      worktreePath: join(dataDir, 'global'),
      repoPath: GLOBAL_WORKSPACE_ID,
      agent: 'claude',
      messages: [],
    });
    writeThread(orch);
    setOrderPlan({
      title: 'Token cap',
      summary: 'Under then over.',
      tokenBudget: 50,
      ownerThreadId: orch.id,
    });
    setOrderDependency({
      waitsOn: { kind: 'pr', ref: '91', label: 'API' },
      gate: 'in-main',
      subject: { kind: 'issue', ref: 'ENG-10', label: 'App' },
      hold: 'start',
      ownerThreadId: orch.id,
    });
    const ran = await executeOrderPlan(orch.id);
    expect(ran.plan.status).toBe('active');
    writeThread({
      ...orch,
      messages: [
        {
          role: 'agent',
          text: 'more',
          ts: new Date().toISOString(),
          usage: { inputTokens: 40, outputTokens: 20 },
        },
      ],
    });
    await expect(executeOrderPlan(orch.id)).rejects.toThrow(/tokens 60 meet or exceed budget 50/);
    expect(getOrderPlan(orch.id)?.status).toBe('active');
  });
});

