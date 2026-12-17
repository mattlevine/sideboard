// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { MacCloudStatus, ScheduledTask } from '@sideboard-ai/core';
import { NeedsYouAutomations } from './NeedsYouAutomations';
import { needsYouSettledEmpty } from '../lib/cloud-status';

// An automation that keeps failing is a Needs you row, not a silent retry loop.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
const runSchedule = vi.fn(async () => ({}));
const updateSchedule = vi.fn(async () => ({}));
beforeEach(() => {
  runSchedule.mockClear();
  updateSchedule.mockClear();
  (window as unknown as { sideboard: unknown }).sideboard = {
    runSchedule,
    updateSchedule,
    listSchedules: async () => [],
    onSchedulesChanged: () => () => {},
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const failing = {
  id: 'sched-1',
  name: 'Brightsy daily AI cost review',
  enabled: true,
  lastError: 'Sideboard quit or stalled while this run was starting.',
  runs: [
    { at: '2026-12-17T16:00:00.000Z', threadId: null, error: 'x' },
    { at: '2026-12-16T16:00:00.000Z', threadId: null, error: 'x' },
    { at: '2026-12-15T16:00:00.000Z', threadId: null, error: 'x' },
  ],
} as unknown as ScheduledTask;

describe('Needs you → automations that keep failing', () => {
  it('names the automation and its streak, and Run now / Turn off act on it', async () => {
    act(() => root.render(createElement(NeedsYouAutomations, { automations: [failing] })));
    const text = container.textContent ?? '';
    expect(text).toContain('Brightsy daily AI cost review');
    expect(text).toContain('failed 3 runs in a row');
    expect(text).toContain('Sideboard quit or stalled');
    const [turnOff, runNow] = [...container.querySelectorAll('button')];
    await act(async () => runNow!.click());
    expect(runSchedule).toHaveBeenCalledWith('sched-1');
    await act(async () => turnOff!.click());
    expect(updateSchedule).toHaveBeenCalledWith('sched-1', { enabled: false });
  });

  it('keeps an otherwise empty inbox from reading "Nothing needs you"', () => {
    const cloud = { view: { kind: 'none' }, asks: [], notices: [] } as unknown as MacCloudStatus;
    const base = { reviewsReady: true, reviewsError: null, rows: 0, reviews: 0, connectorPending: 0, mcpSignIns: 0, cloud, cloudRows: [] };
    expect(needsYouSettledEmpty({ ...base, automations: 1 })).toBe(false);
    expect(needsYouSettledEmpty({ ...base, automations: 0 })).toBe(true);
  });
});
