import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setOrderDependency, setOrderPlan } from '../order/order.js';
import { createEmptyThread, deleteThreadRecord, writeThread } from '../store/thread-store.js';
import type { Thread, ThreadMessage, TokenUsage } from '../types/thread.js';
import { countWords, PROMPT_WORD_BUDGETS } from './prompt-budget.js';
import { formatElapsed, formatTurnMeter, sinceFirstPromptMs, turnMeterLine, type TurnMeterCap } from './turn-meter.js';

const NOW = Date.parse('2026-12-23T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;

const user = (ts: string): ThreadMessage => ({ role: 'user', text: 'go', ts });
const reply = (usage: TokenUsage, ts: string = ago(0)): ThreadMessage => ({
  role: 'agent',
  text: 'done',
  usage,
  ts,
});

describe('formatElapsed', () => {
  it('uses the two largest units that matter', () => {
    expect(formatElapsed(0)).toBe('0s');
    expect(formatElapsed(45_000)).toBe('45s');
    expect(formatElapsed(12 * MIN + 59_000)).toBe('12m');
    expect(formatElapsed(134 * MIN)).toBe('2h 14m');
    expect(formatElapsed(76 * 60 * MIN)).toBe('3d 4h');
    expect(formatElapsed(-5_000)).toBe('0s');
  });
});

describe('sinceFirstPromptMs', () => {
  it('counts from the earliest prompt, compacted turns included', () => {
    expect(
      sinceFirstPromptMs(
        { compactedMessages: [user(ago(90 * MIN))], messages: [user(ago(5 * MIN))] },
        NOW,
      ),
    ).toBe(90 * MIN);
  });

  it('is null before there is a prompt', () => {
    expect(sinceFirstPromptMs({ messages: [] }, NOW)).toBeNull();
    expect(sinceFirstPromptMs({ messages: [reply({ inputTokens: 1, outputTokens: 1 })] }, NOW)).toBeNull();
  });
});

describe('formatTurnMeter', () => {
  it('says nothing is recorded on a first turn with no cap', () => {
    expect(formatTurnMeter({ elapsedMs: 0, usage: null })).toBe(
      "Turn meter: 0s since this chat's first prompt; this chat's recorded spend: none yet.",
    );
  });

  it('shows tokens when the harness reports no USD', () => {
    expect(
      formatTurnMeter({
        elapsedMs: 3 * MIN,
        usage: { inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 34 },
      }),
    ).toContain("this chat's recorded spend: 1,234 tokens.");
  });

  it('never prints sub-cent spend or a sub-cent cap as zero', () => {
    const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0.001 };
    expect(formatTurnMeter({ elapsedMs: 0, usage })).toContain('recorded spend: <$0.01.');
    expect(
      formatTurnMeter({ elapsedMs: 0, usage: null, cap: { spendLimitUsd: 0.001, usage: null, own: true } }),
    ).toContain('plan cap <$0.01, <$0.01 left.');
  });

  it('shows tokens for a recorded $0 that used tokens, and leaves the cap math alone', () => {
    const usage = { inputTokens: 1_000, outputTokens: 200, costUsd: 0 };
    expect(
      formatTurnMeter({ elapsedMs: 0, usage, cap: { spendLimitUsd: 2, usage, own: true } }),
    ).toContain("this chat's recorded spend: 1,200 tokens; plan cap $2.00, $2.00 left.");
    expect(
      formatTurnMeter({ elapsedMs: 0, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } }),
    ).toContain('recorded spend: $0.00.');
  });

  it('keeps every variant within the prompt budget', () => {
    const usages = [
      null,
      { inputTokens: 1_000, outputTokens: 500 },
      { inputTokens: 1_000, outputTokens: 500, costUsd: 0 },
      { inputTokens: 1_000, outputTokens: 500, costUsd: 1.37 },
    ];
    const caps: Array<TurnMeterCap | null> = [null];
    for (const usage of [...usages, 'unknown' as const]) {
      for (const own of [true, false]) {
        for (const limits of [{ spendLimitUsd: 5 }, { tokenBudget: 2_000_000 }, { spendLimitUsd: 5, tokenBudget: 2_000_000 }]) {
          caps.push({ ...limits, usage, own });
        }
      }
    }
    let longest = '';
    for (const elapsedMs of [0, 134 * MIN, 76 * 60 * MIN]) {
      for (const usage of usages) {
        for (const cap of caps) {
          const line = formatTurnMeter({ elapsedMs, usage, cap });
          if (countWords(line) > countWords(longest)) longest = line;
        }
      }
    }
    expect(countWords(longest), longest).toBeLessThanOrEqual(PROMPT_WORD_BUDGETS['turn-meter.line']);
  });

  it('shows what is left under both caps', () => {
    const usage = { inputTokens: 900, outputTokens: 100, costUsd: 1.37 };
    expect(
      formatTurnMeter({
        elapsedMs: 134 * MIN,
        usage,
        cap: { spendLimitUsd: 5, tokenBudget: 2_000_000, usage, own: true },
      }),
    ).toBe(
      "Turn meter: 2h 14m since this chat's first prompt; this chat's recorded spend: $1.37; plan cap $5.00, $3.63 left; plan budget 2,000,000 tokens, 1,999,000 left.",
    );
  });

  it("names the orchestration chat's spend once when both caps apply", () => {
    const usage = { inputTokens: 900, outputTokens: 100 };
    expect(
      formatTurnMeter({
        elapsedMs: 0,
        usage: null,
        cap: { spendLimitUsd: 5, tokenBudget: 2_000_000, usage, own: false },
      }),
    ).toContain(
      "plan cap $5.00, no USD recorded against it; plan budget 2,000,000 tokens, 1,999,000 left; both on the orchestration chat's spend.",
    );
  });

  it('omits the remainder when the spend behind a cap is unknown', () => {
    const line = formatTurnMeter({
      elapsedMs: 0,
      usage: null,
      cap: { spendLimitUsd: 5, tokenBudget: 1_000, usage: 'unknown', own: false },
    });
    expect(line).toContain("plan cap $5.00; plan budget 1,000 tokens; both on the orchestration chat's spend.");
    expect(line).not.toContain('left');
  });

  it('says whose spend the cap counts for a chat that does not own the plan', () => {
    expect(
      formatTurnMeter({
        elapsedMs: 0,
        usage: null,
        cap: { spendLimitUsd: 2, usage: { inputTokens: 1, outputTokens: 1, costUsd: 9 }, own: false },
      }),
    ).toContain("plan cap $2.00 on the orchestration chat's spend, $0.00 left.");
  });

  it('does not invent a USD remainder when no USD was recorded', () => {
    const usage = { inputTokens: 10, outputTokens: 5 };
    expect(
      formatTurnMeter({ elapsedMs: 0, usage, cap: { spendLimitUsd: 2, usage, own: true } }),
    ).toContain('plan cap $2.00, no USD recorded against it.');
  });
});

describe('turnMeterLine', () => {
  let dataDir: string;
  let prev: string | undefined;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-turn-meter-'));
    prev = process.env.SIDEBOARD_APP_DATA;
    process.env.SIDEBOARD_APP_DATA = dataDir;
  });

  afterEach(() => {
    if (prev === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prev;
    rmSync(dataDir, { recursive: true, force: true });
  });

  function seed(
    input: { parent?: Thread; messages?: ThreadMessage[]; orchestrator?: boolean; sub?: boolean } = {},
  ): Thread {
    const worktreePath = join(dataDir, `wt-${Math.random().toString(36).slice(2)}`);
    mkdirSync(worktreePath, { recursive: true });
    const thread = createEmptyThread({
      title: 'Meter',
      sourceType: input.orchestrator ? 'orchestration' : 'branch',
      sourceRef: 'main',
      branchName: 'thread/meter',
      worktreePath,
      repoPath: join(dataDir, 'repo'),
      agent: 'claude',
      status: 'idle',
    });
    if (input.parent) thread.parentThreadId = input.parent.id;
    if (input.sub) thread.subOrchestrator = true;
    thread.messages = input.messages ?? [user(ago(10 * MIN))];
    writeThread(thread);
    return thread;
  }

  const spent = (costUsd: number) => reply({ inputTokens: 100, outputTokens: 10, costUsd }, ago(9 * MIN));

  it('leaves the cap out when no plan sets one', () => {
    const chat = seed({ messages: [user(ago(10 * MIN)), spent(0.5)] });
    setOrderPlan({ title: 'No cap', ownerThreadId: chat.id });
    expect(turnMeterLine(chat, NOW)).toBe(
      "Turn meter: 10m since this chat's first prompt; this chat's recorded spend: $0.50.",
    );
  });

  it("gives the plan's own chat what is left under it", () => {
    const owner = seed({ orchestrator: true, messages: [user(ago(10 * MIN)), spent(1.25)] });
    setOrderPlan({ title: 'Capped', ownerThreadId: owner.id, spendLimitUsd: 5 });
    expect(turnMeterLine(owner, NOW)).toContain("recorded spend: $1.25; plan cap $5.00, $3.75 left.");
  });

  it("measures a worker's cap against the orchestration chat above it", () => {
    const owner = seed({ orchestrator: true, messages: [user(ago(20 * MIN)), spent(4)] });
    setOrderPlan({ title: 'Capped', ownerThreadId: owner.id, spendLimitUsd: 5 });
    const child = seed({ parent: owner, messages: [user(ago(MIN)), spent(0.1)] });
    const grandchild = seed({ parent: child });
    expect(turnMeterLine(child, NOW)).toContain(
      "recorded spend: $0.10; plan cap $5.00 on the orchestration chat's spend, $1.00 left.",
    );
    expect(turnMeterLine(grandchild, NOW)).toContain('$1.00 left');
  });

  it('gives a step chat the cap of the plan that names it', () => {
    const owner = seed({ orchestrator: true, messages: [user(ago(20 * MIN)), spent(2)] });
    const step = seed();
    const plan = setOrderPlan({ title: 'Capped', ownerThreadId: owner.id, tokenBudget: 1_000 });
    setOrderDependency({
      waitsOn: { kind: 'pr', ref: '12' },
      gate: 'in-main',
      subject: { kind: 'workspace', ref: step.id },
      hold: 'start',
      planId: plan.id,
      ownerThreadId: owner.id,
    });
    expect(turnMeterLine(step, NOW)).toContain(
      "plan budget 1,000 tokens on the orchestration chat's spend, 890 left.",
    );
    expect(turnMeterLine(seed(), NOW)).not.toContain('plan budget');
  });

  const capped = () => {
    const owner = seed({ orchestrator: true, messages: [user(ago(20 * MIN)), spent(4)] });
    setOrderPlan({ title: 'Capped', ownerThreadId: owner.id, spendLimitUsd: 5 });
    return owner;
  };

  it('does not give a forked orchestrator or its workers the original cap', () => {
    const owner = capped();
    // A fork points at its source but has no sub-orchestrator marker: top level.
    const fork = seed({ orchestrator: true, parent: owner });
    const worker = seed({ parent: fork });
    expect(turnMeterLine(fork, NOW)).not.toContain('plan cap');
    expect(turnMeterLine(worker, NOW)).not.toContain('plan cap');
  });

  it('gives a sub-orchestrator and its workers the cap above them', () => {
    const owner = capped();
    const under = seed({ orchestrator: true, parent: owner, sub: true });
    expect(turnMeterLine(under, NOW)).toContain('$1.00 left');
    expect(turnMeterLine(seed({ parent: under }), NOW)).toContain('$1.00 left');
    // A forked worktree chat still reports to the orchestrator above its source.
    expect(turnMeterLine(seed({ parent: seed({ parent: owner }) }), NOW)).toContain('$1.00 left');
  });

  it('keeps the cap across a quota continuation', () => {
    const owner = capped();
    const before = seed({ parent: owner });
    const next = seed({ orchestrator: true, parent: owner });
    next.quotaContinuedFromId = owner.id;
    writeThread(next);
    owner.quotaContinuationIds = [next.id];
    writeThread(owner);
    const after = seed({ parent: next });
    for (const chat of [next, before, after]) {
      expect(turnMeterLine(chat, NOW)).toContain("plan cap $5.00 on the orchestration chat's spend, $1.00 left.");
    }
    // The same when history cleanup has since purged the chat that owns the plan.
    deleteThreadRecord(owner.id);
    expect(turnMeterLine(next, NOW)).toContain("plan cap $5.00 on the orchestration chat's spend.");
  });

  it("omits the remainder once the plan's owner is purged but a step still names a worker", () => {
    const owner = capped();
    const step = seed({ parent: owner });
    setOrderDependency({
      waitsOn: { kind: 'pr', ref: '12' },
      gate: 'in-main',
      subject: { kind: 'workspace', ref: step.id },
      hold: 'start',
      ownerThreadId: owner.id,
    });
    expect(turnMeterLine(step, NOW)).toContain('$1.00 left');
    deleteThreadRecord(owner.id);
    const line = turnMeterLine(step, NOW);
    expect(line).toContain("plan cap $5.00 on the orchestration chat's spend.");
    expect(line).not.toContain('left');
  });
});
