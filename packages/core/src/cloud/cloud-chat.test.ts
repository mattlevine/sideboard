import { afterEach, describe, expect, it } from 'vitest';
import { workspaceOp } from './client/client-flows.js';
import { readWorkspacePage } from './client/queue-client.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { startWorkspaces, type TestMachine } from './testing/workspace-stack.js';

/**
 * C10 (docs/system/self-hosted-cloud.md §25.7): a cloud chat read on the
 * phone. Opening one wakes nothing; a send wakes its machine and runs once.
 */
describe('C10: reading a cloud chat', { timeout: 60_000 }, () => {
  let stack: CloudStack | undefined;
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
    stack = undefined;
  });

  async function setup() {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const phone = await addPhone(stack, mac);
    const wakes: string[] = [];
    let a!: TestMachine;
    const ws = await startWorkspaces(stack, {
      wake: async (id) => {
        wakes.push(id);
        a.start();
        await until(() => a.host.connected, 5000, 'woken');
        return true;
      },
    });
    closers.push(() => ws.close(), () => mac.close(), () => phone.close());
    a = await ws.machine({ project: '/a' });
    a.start();
    await until(() => a.host.connected, 5000, 'connected');
    const turnsDone = (n: number) => until(() => a.host.store.chat('c')?.turns.filter((t) => t.state === 'done').length === n, 15_000, `${n} turns`);
    const page = () => readWorkspacePage(phone, a.workspaceId, 'c');
    const said = async () => (await page())?.page.messages.filter((m) => m.role === 'user').map((m) => m.text) ?? null;
    return { phone, a, wakes, turnsDone, page, said };
  }

  it('reads a running chat live, and a stopped one from the copy without waking it', async () => {
    const t = await setup();
    expect((await workspaceOp(t.phone, t.a.workspaceId, 'send', { chatId: 'c', text: 'first' })).view).toBe('applied');
    await t.turnsDone(1);
    expect(await t.page()).toMatchObject({ live: true });
    expect(await t.said()).toEqual(['first']);

    await t.a.stop();
    await until(() => stack!.host.router.connectedMachines().length === 0, 5000, 'stopped');
    expect(await t.page()).toMatchObject({ live: false });
    expect(await t.said()).toEqual(['first']);
    expect(await readWorkspacePage(t.phone, t.a.workspaceId, 'never-was')).toBeNull();
    expect(await readWorkspacePage(t.phone, 'ws_nothing', 'c')).toBeNull();
    expect(t.wakes).toEqual([]);

    expect((await workspaceOp(t.phone, t.a.workspaceId, 'send', { chatId: 'c', text: 'second' })).view).toBe('applied');
    expect(t.wakes).toEqual([t.a.workspaceId]);
    await t.turnsDone(2);
    expect(await t.said()).toEqual(['first', 'second']);
  });

  it('keeps the page from a turn that ended while nobody was reading', async () => {
    const t = await setup();
    await workspaceOp(t.phone, t.a.workspaceId, 'send', { chatId: 'c', text: 'unread' });
    await t.turnsDone(1);
    await new Promise((r) => setTimeout(r, 500)); // the turn event reaches the host, which takes the page
    await t.a.stop();
    await until(() => stack!.host.router.connectedMachines().length === 0, 5000, 'stopped');
    expect(await t.said()).toEqual(['unread']);
    expect(t.wakes).toEqual([]);
  });

  it('drops the copy of a workspace that was archived', async () => {
    const t = await setup();
    await workspaceOp(t.phone, t.a.workspaceId, 'send', { chatId: 'c', text: 'gone soon' });
    await t.turnsDone(1);
    expect(await t.said()).toEqual(['gone soon']);
    await t.a.stop();
    stack!.host.machines.update(t.a.workspaceId, { state: 'archived' });
    expect(await t.page()).toBeNull();
  });
});
