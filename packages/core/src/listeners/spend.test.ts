import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  costUsdFromWakeThread,
  getListenerSpentUsd,
  isListenerSpendExhausted,
  noteListenerWake,
  parseListenerSpend,
  resetListenerSpentForTests,
  settleListenerSpent,
  setListenerSpentUsdForTests,
} from './spend.js';

describe('parseListenerSpend', () => {
  it('parses plan-shaped JSON spendLimitUsd', () => {
    expect(parseListenerSpend('{"spendLimitUsd": 1.5}\n')).toBe(1.5);
  });

  it('parses a bare positive number on the first line', () => {
    expect(parseListenerSpend('\n  2  \nnoise\n')).toBe(2);
  });

  it('returns null for empty, invalid, or non-positive bodies', () => {
    expect(parseListenerSpend(null)).toBeNull();
    expect(parseListenerSpend('')).toBeNull();
    expect(parseListenerSpend('{"spendLimitUsd": 0}')).toBeNull();
    expect(parseListenerSpend('{"spendLimitUsd": -1}')).toBeNull();
    expect(parseListenerSpend('{"tokenBudget": 10}')).toBeNull();
    expect(parseListenerSpend('not-json')).toBeNull();
    expect(parseListenerSpend('{')).toBeNull();
  });
});

describe('isListenerSpendExhausted', () => {
  it('is false when there is no cap (missing spend)', () => {
    expect(isListenerSpendExhausted({ spendLimitUsd: null }, 99)).toBe(false);
  });

  it('is false while recorded spend is under the cap', () => {
    expect(isListenerSpendExhausted({ spendLimitUsd: 1 }, 0.5)).toBe(false);
  });

  it('is true at and over the cap', () => {
    expect(isListenerSpendExhausted({ spendLimitUsd: 1 }, 1)).toBe(true);
    expect(isListenerSpendExhausted({ spendLimitUsd: 1 }, 1.25)).toBe(true);
  });
});

describe('listener spent ledger', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-listen-spend-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    resetListenerSpentForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('attributes recorded costUsd from a finished wake thread', () => {
    noteListenerWake({
      repoPath: '/repo',
      id: 'mail',
      threadId: 'orch-1',
      wakeText: '[Listener: mail]\nwake',
    });
    settleListenerSpent({
      readThreadById: () => ({
        status: 'idle',
        messages: [
          { role: 'user', text: '[Listener: mail]\nwake' },
          { role: 'agent', text: 'noted', usage: { costUsd: 0.4 } },
        ],
      }),
    });
    expect(getListenerSpentUsd('/repo', 'mail')).toBeCloseTo(0.4, 10);
  });

  it('setListenerSpentUsdForTests writes the ledger used by getters', () => {
    setListenerSpentUsdForTests('/repo', 'mail', 2);
    expect(getListenerSpentUsd('/repo', 'mail')).toBe(2);
  });
});

describe('costUsdFromWakeThread', () => {
  it('waits while the wake turn is still running', () => {
    expect(
      costUsdFromWakeThread('[Listener: mail]\nwake', {
        status: 'running',
        messages: [{ role: 'user', text: '[Listener: mail]\nwake' }],
      }),
    ).toBeNull();
  });

  it('returns zero when the turn finished without costUsd', () => {
    expect(
      costUsdFromWakeThread('[Listener: mail]\nwake', {
        status: 'idle',
        messages: [
          { role: 'user', text: '[Listener: mail]\nwake' },
          { role: 'agent', text: 'ok' },
        ],
      }),
    ).toBe(0);
  });
});
