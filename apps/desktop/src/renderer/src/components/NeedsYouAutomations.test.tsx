// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { MacCloudStatus, ScheduledTask } from '@sideboard-ai/core';
import { NeedsYouAutomations } from './NeedsYouAutomations';
import { reloadCommandAutomations } from '../lib/command-automations-status';
import { needsYouSettledEmpty } from '../lib/cloud-status';
import { applySchedules } from '../lib/schedules-status';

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
    listSchedules: async () => [failing],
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
    await act(async () => root.render(createElement(NeedsYouAutomations)));
    const text = container.textContent ?? '';
    expect(text).toContain('Brightsy daily AI cost review');
    expect(text).toContain('failed 3 runs in a row');
    expect(text).toContain('Sideboard quit or stalled');
    // These never started, so the timer is waiting.
    expect(text).toContain('It now waits longer between tries until one starts.');
    const [turnOff, runNow] = [...container.querySelectorAll('button')];
    await act(async () => runNow!.click());
    expect(runSchedule).toHaveBeenCalledWith('sched-1');
    await act(async () => turnOff!.click());
    expect(updateSchedule).toHaveBeenCalledWith('sched-1', { enabled: false });
  });

  it('says a report came from the cloud, and keeps every waiting one within reach', async () => {
    const report = { id: '2-0', at: '2026-12-17T16:00:00.000Z', sentTo: null, reason: 'From your cloud. It was not sent to a chat.', cloud: true };
    const older = { ...report, id: '1-0', text: 'an older stand-in report' };
    const row = { id: 'auto-1', name: 'Stand-in check', enabled: true, runs: [], lastRunAt: null, waiting: { count: 2, latest: { ...report, text: 'the newest stand-in report' } } };
    Object.assign(window.sideboard, {
      listCommandAutomations: async () => [row],
      listCommandProposals: async () => [],
      listRestorableAutomations: async () => ({}),
      listCommandReports: async () => [row.waiting.latest, older],
    });
    await act(async () => root.render(createElement(NeedsYouAutomations)));
    await act(async () => reloadCommandAutomations());
    expect(container.textContent).toContain('has a report from your cloud');
    expect(container.textContent).toContain('2 results, the newest below.');
    expect(container.textContent).not.toContain('an older stand-in report');
    const kept = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Kept output')!;
    await act(async () => kept.click());
    expect(container.textContent).toContain('an older stand-in report');
  });

  it('adds a new cloud report to the open list', async () => {
    const report = (id: string, text: string) => ({ id, at: '2026-12-17T16:00:00.000Z', sentTo: null, reason: 'From your cloud.', cloud: true, text });
    const kept = [report('2-0', 'the second stand-in report'), report('1-0', 'the first stand-in report')];
    // No run on this Mac: only the waiting reports change.
    const row = () => ({ id: 'auto-1', name: 'Stand-in check', enabled: true, runs: [], lastRunAt: null, waiting: { count: kept.length, latest: kept[0] } });
    Object.assign(window.sideboard, {
      listCommandAutomations: async () => [row()],
      listCommandProposals: async () => [],
      listRestorableAutomations: async () => ({}),
      listCommandReports: async () => [...kept],
    });
    await act(async () => root.render(createElement(NeedsYouAutomations)));
    await act(async () => reloadCommandAutomations());
    await act(async () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Kept output')!.click());
    kept.unshift(report('3-0', 'the third stand-in report'));
    kept.push(report('0-0', 'a row only the refetched list holds'));
    await act(async () => reloadCommandAutomations());
    expect(container.textContent).toContain('a row only the refetched list holds');
  });

  it('keeps an otherwise empty inbox from reading "Nothing needs you"', () => {
    const cloud = { view: { kind: 'none' }, asks: [], notices: [] } as unknown as MacCloudStatus;
    const base = { reviewsReady: true, reviewsError: null, rows: 0, reviews: 0, connectorPending: 0, mcpSignIns: 0, cloud, cloudRows: [] };
    expect(needsYouSettledEmpty({ ...base, automations: 1 })).toBe(false);
    expect(needsYouSettledEmpty({ ...base, automations: 0 })).toBe(true);
  });

  it('still says why while a retry is running, which has cleared lastError', async () => {
    const retrying = {
      ...failing,
      lastError: null,
      runs: [
        { at: '2026-12-18T16:00:00.000Z', threadId: 'c1', running: { pid: 1, sent: 'x' } },
        { at: '2026-12-17T16:00:00.000Z', threadId: 'c1', error: 'Invalid API key' },
        ...failing.runs.slice(1),
      ],
    };
    await act(async () => root.render(createElement(NeedsYouAutomations)));
    // As `schedules:changed` does: the list is kept between mounts.
    await act(async () => applySchedules([retrying as unknown as ScheduledTask]));
    expect(container.textContent).toContain('failed 3 runs in a row');
    expect(container.textContent).toContain('Invalid API key');
  });

  it('says it keeps its schedule when the turns failed, as they never slow it', async () => {
    const failed = { ...failing, runs: failing.runs.map((run) => ({ ...run, promptSent: true })) };
    await act(async () => root.render(createElement(NeedsYouAutomations)));
    await act(async () => applySchedules([failed as unknown as ScheduledTask]));
    expect(container.textContent).toContain('It keeps running on its schedule.');
    expect(container.textContent).not.toContain('waits longer');
  });
});
