import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const armSchedules = vi.hoisted(() => vi.fn());
vi.mock('../../orchestrator/schedule-runner.js', () => ({ armSchedules }));

const { setScheduleGate } = await import('../../orchestrator/schedule-gate.js');
const { macAutomationsPath } = await import('./mac-ledger.js');
const { macAutomations } = await import('./mac-wiring.js');

const dir = mkdtempSync(join(tmpdir(), 'mac-wiring-'));
afterEach(() => {
  setScheduleGate(null);
  rmSync(dir, { recursive: true, force: true });
});

describe('the Mac’s cloud automation wiring', () => {
  it('arms prompt and command timers again when a firing time may have moved', async () => {
    writeFileSync(macAutomationsPath(dir), JSON.stringify({ v: 1, listed: true, runs: [] }));
    const handle = macAutomations(() => null, () => dir);
    // A wake forgets what the host said, so the timers are set again.
    await handle.wake();
    expect(armSchedules).toHaveBeenCalled();
  });
});
