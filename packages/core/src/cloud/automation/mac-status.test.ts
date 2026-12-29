import { afterEach, describe, expect, it } from 'vitest';
import { setScheduleGate } from '../../orchestrator/schedule-gate.js';
import type { CloudAutomationState } from './alert-wire.js';
import { ranStatus, reachStatus } from './mac-status.js';

const state = (over: Partial<CloudAutomationState> = {}): CloudAutomationState => ({
  automationId: 'auto-1',
  grantHash: 'hash-1',
  version: 'v1',
  test: 'passed',
  earlier: false,
  last: { at: Date.UTC(2026, 0, 2, 12), ok: true, error: null },
  ...over,
});

afterEach(() => setScheduleGate(null));

describe('F17: what Cloud runs says', () => {
  it('tells not yet run from worked from failed', () => {
    expect(ranStatus(undefined)).toEqual({ state: 'untried', status: 'Sent. Not yet run in your cloud.' });
    expect(ranStatus(state({ test: 'none', last: null }))).toMatchObject({ state: 'untried' });
    expect(ranStatus(state())).toMatchObject({ state: 'ready', status: expect.stringContaining('Its last cloud run worked') });
    expect(ranStatus(state({ test: 'failed' })).status).toBe('Last version failed its test run in your cloud, and there is no earlier one to run.');
    // A first run that never got as far as a test.
    const lost = ranStatus(state({ test: 'none', last: { at: 0, ok: false, error: 'the machine would not start' } }));
    expect(lost).toMatchObject({ state: 'failed', status: expect.stringContaining('the machine would not start') });
  });

  it('says what the Mac can know with the cloud out of reach', () => {
    const at = { reachable: false, sent: true, safeToRunTwice: false };
    expect(reachStatus('auto-1', at)?.status).toContain('may wait here too');
    expect(reachStatus('auto-1', { ...at, safeToRunTwice: true })?.status).toContain('may run there too');
    expect(reachStatus('auto-1', { ...at, sent: false })?.status).toContain('runs here as before');
    expect(reachStatus('auto-1', { ...at, reachable: true })).toBeNull();
    setScheduleGate({ gates: () => true, dueAt: (_id, own) => own, claim: async () => ({}), waiting: () => true });
    expect(reachStatus('auto-1', { ...at, reachable: true })).toMatchObject({ state: 'unreached', status: expect.stringContaining('Waiting on this Mac too') });
  });
});
