import { afterEach, describe, expect, it } from 'vitest';
import { orgDisplayName } from './org-tree.js';
import {
  applyTopChatLabel,
  setTopChatLabel,
  subscribeTopChatLabel,
  topChatLabel,
  topChatLabelId,
} from './top-chat-label.js';

describe('top-chat-label', () => {
  afterEach(() => setTopChatLabel('chief-of-staff'));

  it('defaults to Chief of Staff and leaves default copy alone', () => {
    expect(topChatLabel()).toBe('Chief of Staff');
    expect(applyTopChatLabel('Reports to the Chief of Staff.')).toBe('Reports to the Chief of Staff.');
  });

  it('rewrites copy for Chief Orchestrator, keeping the article', () => {
    setTopChatLabel('chief-orchestrator');
    expect(applyTopChatLabel('The Chief of Staff is on top; report to the Chief of Staff. Chief of Staff →')).toBe(
      'The Chief Orchestrator is on top; report to the Chief Orchestrator. Chief Orchestrator →',
    );
    expect(orgDisplayName({ title: 'Chief of Staff', chiefOfStaff: true })).toBe('Chief Orchestrator');
  });

  it('drops the article for Sideboard', () => {
    setTopChatLabel('sideboard');
    expect(applyTopChatLabel('The Chief of Staff delegates; ask the Chief of Staff.')).toBe(
      'Sideboard delegates; ask Sideboard.',
    );
  });

  it('falls back to the default on unknown ids and notifies on change', () => {
    let calls = 0;
    const off = subscribeTopChatLabel(() => calls++);
    setTopChatLabel('sideboard');
    setTopChatLabel('sideboard');
    setTopChatLabel('toString');
    off();
    setTopChatLabel('sideboard');
    expect(calls).toBe(2);
    expect(topChatLabelId()).toBe('sideboard');
  });
});
