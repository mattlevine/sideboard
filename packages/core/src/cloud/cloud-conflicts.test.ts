import { afterEach, describe, expect, it } from 'vitest';
import { workspaceOp } from './client/client-flows.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { startWorkspaces } from './testing/workspace-stack.js';

/**
 * Conflicts decided at the owner (docs/system/self-hosted-cloud.md §18.4):
 * the workspace host decides each under its chat lock, with a receipt.
 */
describe('conflicts on a cloud workspace (§18.4)', () => {
  let stack: CloudStack;
  let ws: Awaited<ReturnType<typeof startWorkspaces>>;
  afterEach(async () => {
    await ws?.close();
    await stack?.close();
  });

  it('a delayed Stop never stops a newer turn; dropQueue drops queued sends with receipts; archive racing a send; two Leads adopting (S2 check 35, partial: the phone and desktop answering one ask needs workspace asks, which S2 does not build yet)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, []);
    const phone = await addPhone(stack, mac);
    ws = await startWorkspaces(stack);
    const a = await ws.machine({ project: '/a', harness: ws.recorder(60_000) });
    a.start();
    await until(() => a.host.connected, 5000, 'connected');
    await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c', text: 'one' });
    await until(() => a.host.runningTurns() === 1, 5000, 'turn one');
    const first = a.host.store.chat('c')!.turns[0]!.turnId;
    // Stop turn one, then a newer turn runs; a late Stop for turn one is a no-op.
    expect((await workspaceOp(mac, a.workspaceId, 'stop', { chatId: 'c', turnId: first })).outcome).toMatchObject({ stopped: first });
    await until(() => a.host.runningTurns() === 0, 5000, 'stopped');
    await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c', text: 'two' });
    await until(() => a.host.runningTurns() === 1, 5000, 'turn two');
    const late = await workspaceOp(phone, a.workspaceId, 'stop', { chatId: 'c', turnId: first });
    expect(late.outcome).toEqual({ noop: 'already finished' });
    expect(a.host.runningTurns()).toBe(1);
    // Queued sends stay queued through a plain Stop; dropQueue drops them, with receipts.
    const q1 = await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c', text: 'queued 1' });
    expect(q1.outcome).toEqual({ queued: true });
    const second = a.host.store.chat('c')!.turns.at(-1)!.turnId;
    const dropped = await workspaceOp(mac, a.workspaceId, 'stop', { chatId: 'c', turnId: second, dropQueue: true });
    expect(dropped.outcome).toMatchObject({ dropped: [q1.opId] });
    // Two Leads adopt with the same expectedOwner: exactly one wins.
    const [x, y] = await Promise.all([
      workspaceOp(mac, a.workspaceId, 'adopt', { chatId: 'c', expectedOwner: null, owner: 'mac:m/lead-1' }),
      workspaceOp(phone, a.workspaceId, 'adopt', { chatId: 'c', expectedOwner: null, owner: 'mac:m/lead-2' }),
    ]);
    expect([x.view, y.view].sort()).toEqual(['applied', 'refused']);
    // Archive first: a later send is refused ("archived").
    await until(() => a.host.runningTurns() === 0, 5000, 'idle');
    expect((await workspaceOp(mac, a.workspaceId, 'archive', { chatId: 'c' })).view).toBe('applied');
    const after = await workspaceOp(phone, a.workspaceId, 'send', { chatId: 'c', text: 'too late' });
    expect(after.view).toBe('refused');
    expect(after.reason).toBe('archived');
  }, 30_000);
});
