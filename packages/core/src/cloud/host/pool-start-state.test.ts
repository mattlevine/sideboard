import { describe, expect, it, vi } from 'vitest';
import type { FlyMachineState } from '../fly/fly-api.js';
import type { WorkspacePoolManager } from './host-pool.js';
import type { WorkspaceRow } from './machine-registry.js';
import { noteFlyState } from './pool-start.js';

/** Fly's events say stopped. A row still reading `starting` is also what a start in flight looks like. */
describe('correcting a machine that reads as on', () => {
  async function note({ fly, connected = false, waking = false }: { fly: FlyMachineState; connected?: boolean; waking?: boolean }) {
    const row = { workspaceId: 'w', machineId: 'm', state: 'starting' } as WorkspaceRow;
    const update = vi.fn();
    const reservations = new Map<string, unknown>();
    const pool = {
      states: new Map(),
      reservations,
      config: { app: 'app' },
      host: { machines: { byWorkspace: () => row, update }, router: { control: () => (connected ? {} : null) } },
      // A wake can begin while Fly is being asked.
      fly: { getMachine: async () => (waking && reservations.set('m', {}), { state: fly }) },
    } as unknown as WorkspacePoolManager;
    await noteFlyState(pool, row, 'stopped');
    return update.mock.calls;
  }

  it('marks one that started and never connected as off', async () => {
    expect(await note({ fly: 'stopped' })).toEqual([['w', { state: 'stopped' }]]);
  });

  it.each([
    ['Fly now has it started', { fly: 'started' as const }],
    ['Fly is still starting it', { fly: 'starting' as const }],
    ['its workspace is connected', { fly: 'stopped' as const, connected: true }],
    ['a wake began meanwhile', { fly: 'stopped' as const, waking: true }],
  ])('leaves a normal start alone when %s', async (_name, state) => {
    expect(await note(state)).toEqual([]);
  });
});
