import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  costUsdFromWakeThread,
  getListenerSpendForGate,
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

  it('parses pretty-printed JSON spendLimitUsd', () => {
    expect(parseListenerSpend('{\n  "spendLimitUsd": 2.5\n}\n')).toBe(2.5);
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

  it('attributes duplicate wake texts in order without double-counting', () => {
    const wake = '[Listener: mail]\nsame';
    noteListenerWake({ repoPath: '/repo', id: 'mail', threadId: 'orch-1', wakeText: wake });
    noteListenerWake({ repoPath: '/repo', id: 'mail', threadId: 'orch-1', wakeText: wake });
    settleListenerSpent({
      readThreadById: () => ({
        status: 'idle',
        messages: [
          { role: 'user', text: wake },
          { role: 'agent', text: 'a', usage: { costUsd: 0.1 } },
          { role: 'user', text: wake },
          { role: 'agent', text: 'b', usage: { costUsd: 0.2 } },
        ],
      }),
    });
    expect(getListenerSpentUsd('/repo', 'mail')).toBeCloseTo(0.3, 10);
  });

  it('keeps recent missing-thread pending (create race) and tombstones when stale', () => {
    noteListenerWake({
      repoPath: '/repo',
      id: 'mail',
      threadId: 'gone',
      wakeText: '[Listener: mail]\nwake',
    });
    // Fresh note + missing thread: stay pending so the gate still blocks.
    settleListenerSpent({ readThreadById: () => null });
    expect(getListenerSpendForGate('/repo', 'mail', 1)).toBe(1);

    // Stale note: drop without attributing.
    settleListenerSpent({
      readThreadById: () => null,
      nowMs: Date.now() + 25 * 60 * 60 * 1000,
    });
    expect(getListenerSpendForGate('/repo', 'mail', 1)).toBe(0);
    expect(getListenerSpentUsd('/repo', 'mail')).toBe(0);
  });

  it('treats unsettled pending as exhausting the gate while a cap is set', () => {
    noteListenerWake({
      repoPath: '/repo',
      id: 'mail',
      threadId: 'orch-1',
      wakeText: '[Listener: mail]\nwake',
    });
    // Thread file not written yet — pending must remain and exhaust the gate.
    expect(getListenerSpentUsd('/repo', 'mail')).toBe(0);
    expect(getListenerSpendForGate('/repo', 'mail', 5)).toBe(5);
    expect(
      isListenerSpendExhausted(
        { spendLimitUsd: 5 },
        getListenerSpendForGate('/repo', 'mail', 5),
      ),
    ).toBe(true);
    // Unlimited listeners are not blocked by pending.
    expect(getListenerSpendForGate('/repo', 'mail', null)).toBe(0);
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
    ).toEqual({ cost: null, nextFrom: 0 });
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
    ).toEqual({ cost: 0, nextFrom: 2 });
  });

  it('defers missing threads to settle TTL', () => {
    expect(costUsdFromWakeThread('[Listener: mail]\nwake', null)).toEqual({
      cost: null,
      nextFrom: 0,
    });
  });

  it('does not settle on injected notice rows while the turn is still running', () => {
    expect(
      costUsdFromWakeThread('[Listener: mail]\nwake', {
        status: 'running',
        messages: [
          { role: 'user', text: '[Listener: mail]\nwake' },
          {
            role: 'agent',
            text: 'Slack reply from @a: hi — not a command',
          },
        ],
      }),
    ).toEqual({ cost: null, nextFrom: 0 });
  });

  it('skips quota-failover notes and attributes the real turn costUsd', () => {
    expect(
      costUsdFromWakeThread('[Listener: mail]\nwake', {
        status: 'idle',
        messages: [
          { role: 'user', text: '[Listener: mail]\nwake' },
          {
            role: 'agent',
            text: 'Session limit on claude. Sideboard continued on cursor.',
          },
          { role: 'agent', text: 'done', usage: { costUsd: 0.55 } },
        ],
      }),
    ).toEqual({ cost: 0.55, nextFrom: 3 });
  });

  it('waits for costUsd on a real agent row while the chat is still running', () => {
    expect(
      costUsdFromWakeThread('[Listener: mail]\nwake', {
        status: 'running',
        messages: [
          { role: 'user', text: '[Listener: mail]\nwake' },
          { role: 'agent', text: 'working…' },
        ],
      }),
    ).toEqual({ cost: null, nextFrom: 0 });
  });
});
