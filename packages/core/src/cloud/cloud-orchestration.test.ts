import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOrchestrator } from '../orchestrator/orchestrator.js';
import { isOrchestratorThread } from '../store/orchestrator-thread.js';
import { asPerson } from '../store/person-turn.js';
import { listThreads, readThread } from '../store/thread-store.js';
import { createCloudWorkspace, pushSecrets, resumeSession, workspaceOp, type CloudWorkspaceSpec } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { newOpId } from './client/client-outbox.js';
import { readMirrorList } from './client/mirror-client.js';
import { cloudLink } from './cloud-led.js';
import type { AdoptDeps } from './cloud-led-adopt.js';
import { macCloudLed } from './cloud-led-mac.js';
import { LABELS } from './fly/fly-workspaces.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { startPool } from './testing/pool-stack.js';
import { standInSpawner } from './testing/stand-in-claude.js';
import { startWorkspaces } from './testing/workspace-stack.js';
import { visibleRows } from './workspace-rows.js';
import { ORCHESTRATION_BUILTIN_TOOLS } from './workspace/harness-launch.js';

/**
 * §26.6: an orchestration chat started from the phone with the Mac off. A real
 * relay, cloud host, pool on a fake Fly and workspace hosts; the Mac's pickup,
 * orchestrator and thread store are the real ones. What needs a device: the
 * phone's sheet, and a real model's turn.
 */

const spec = (extra: Partial<CloudWorkspaceSpec> = {}): CloudWorkspaceSpec => ({ kind: 'orchestration', project: '', repo: '', branch: '', title: 'Plan the launch', harness: 'claude', askedBy: 'person', ...extra });

async function eventually(check: () => Promise<boolean> | boolean, label: string, ms = 20_000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('§26.6: an orchestration chat in the cloud', { timeout: 120_000 }, () => {
  let stack: CloudStack | undefined;
  const closers: (() => unknown)[] = [];
  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), 'cloud-orch-'));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'data'));
    vi.stubEnv('SIDEBOARD_CLOUD_DIR', join(dir, 'cloud'));
  });
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
    stack = undefined;
    vi.unstubAllEnvs();
  });

  const audited = (event: string) => stack!.host.store.audit().filter((e) => e.event === event);

  async function setup() {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const phone = await addPhone(stack, mac);
    const pool = await startPool(stack, { harness: () => [process.execPath, '-e', "console.log('Here is the plan.')"] });
    closers.push(() => pool.close(), () => mac.close(), () => phone.close());
    // A key shared with every project: a workspace gets it, a cloud Lead must not.
    await pushSecrets(mac, [{ id: 'env:all:SHARED_KEY', project: '', name: 'SHARED_KEY', kind: 'env', version: 1, value: 'not-a-real-key', cloudOnly: true, cloudOnlyConfirmed: true }]);
    return { mac, phone, pool };
  }

  /** The create the phone slice makes: the workspace, with the first message. */
  async function startFrom(phone: CloudClient, text = 'Plan the launch for Friday') {
    const chatId = newOpId();
    const made = await createCloudWorkspace(phone, spec({ first: { chatId, opId: newOpId(), text, title: 'Plan the launch' } }));
    return { chatId, made };
  }

  const turnDone = (pool: Awaited<ReturnType<typeof startPool>>, workspaceId: string, chatId: string) =>
    eventually(() => pool.hostFor(workspaceId)?.store.chat(chatId)?.turns.at(-1)?.state === 'done', 'the turn');

  it('is made from the phone with the Mac off, gets only the sign-in, and says what it is to every device', async () => {
    const t = await setup();
    // The phone can tell that this host makes them.
    expect((await readMirrorList(t.phone)).orchestration).toBe(true);
    t.mac.close(); // the lid is shut
    const { chatId, made } = await startFrom(t.phone);
    expect(made.view).toBe('applied');
    await turnDone(t.pool, made.workspaceId!, chatId);

    const [row] = stack!.host.machines.all();
    expect(row).toMatchObject({ kind: 'orchestration', project: '__global__', repo: '', branch: '', harness: 'claude', askedBy: 'person', title: 'Plan the launch' });
    const [released] = audited('launch-released');
    expect(released!.data.names).toEqual(['CLAUDE_CODE_OAUTH_TOKEN']);
    expect(released!.data.envFiles).toBe(0);
    const machines = await t.pool.fly.listMachines(t.pool.app);
    expect(machines[0]!.metadata[LABELS.kind]).toBe('orchestration');
    // It has no checkout: nothing was cloned.
    expect(existsSync(join(t.pool.volumeFor(made.workspaceId!)!, 'checkout', '.git'))).toBe(false);

    await resumeSession(t.phone);
    await t.phone.catchUp();
    const seen = visibleRows(t.phone.state.rows ?? {});
    expect(seen).toMatchObject([{ kind: 'orchestration', workspaceId: made.workspaceId }]);
    expect(seen[0]!.repo).toBeUndefined();

    // A recovered volume keeps what it is.
    const again = await t.pool.pool.recreate(made.workspaceId!);
    expect(stack!.host.machines.byWorkspace(again!.workspaceId)).toMatchObject({ kind: 'orchestration', repo: '', project: '__global__' });
  });

  it('is not offered by a host deployed without workspaces', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const phone = await addPhone(stack, mac);
    closers.push(() => mac.close(), () => phone.close());
    const list = await readMirrorList(phone);
    expect(list.orchestration).toBeUndefined();
    expect(list.projects).toEqual([]);
  });

  it('refuses another agent and an unknown kind with a reason, and makes no machine', async () => {
    const t = await setup();
    const codex = await createCloudWorkspace(t.phone, spec({ harness: 'codex' }));
    expect(codex).toMatchObject({ view: 'refused', reason: expect.stringContaining('runs on Claude only') });
    const other = await createCloudWorkspace(t.phone, spec({ kind: 'pipeline' as never }));
    expect(other).toMatchObject({ view: 'refused', reason: expect.stringContaining('Update your cloud') });
    expect(stack!.host.machines.all()).toEqual([]);
  });

  it('takes no project or repository from the device that asks', async () => {
    const t = await setup();
    const made = await createCloudWorkspace(t.phone, spec({ project: '/Users/someone/app', repo: 'owner/app', branch: 'main', lead: 'mac:x/y' }));
    expect(made.view).toBe('applied');
    expect(stack!.host.machines.all()[0]).toMatchObject({ project: '__global__', repo: '', branch: '' });
    expect(stack!.host.machines.all()[0]!.lead).toBeUndefined();
  });

  it('opens on the Mac as an orchestration chat when it is back, with no project or worktree, and a send goes to the cloud', async () => {
    const t = await setup();
    const { chatId, made } = await startFrom(t.phone);
    await turnDone(t.pool, made.workspaceId!, chatId);

    const adopt: AdoptDeps = {
      projects: async () => {
        throw new Error('no project is looked up for an orchestration chat');
      },
      create: async () => {
        throw new Error('no worktree');
      },
      tab: () => {
        throw new Error('no tab');
      },
    };
    const led = macCloudLed({ client: () => t.mac, adopt });
    closers.push(() => led.stop());
    const pass = async () => {
      await resumeSession(t.mac);
      await t.mac.catchUp();
      await led.pass();
    };
    await pass();
    const linked = () => listThreads().filter((thread) => cloudLink(thread.id));
    expect(linked()).toHaveLength(1);
    const [thread] = linked();
    expect(isOrchestratorThread(thread!)).toBe(true);
    expect(thread).toMatchObject({ repoPath: '__global__', title: 'Plan the launch', agent: 'claude' });
    expect(cloudLink(thread!.id)).toMatchObject({ workspaceId: made.workspaceId, chatId, startedBy: 'person' });
    await eventually(async () => (await pass(), Boolean(readThread(thread!.id)!.messages.some((m) => m.role === 'agent' && m.text.includes('Here is the plan.')))), 'the reply');

    await asPerson(() => getOrchestrator().send(thread!.id, 'And the announcement'));
    await eventually(() => t.pool.hostFor(made.workspaceId!)!.store.chat(chatId)!.turns.length === 2, 'the second turn');
    await pass();
    expect(linked()).toHaveLength(1);
  });

  it('starts Claude with no shell, no file tools and only the tools an orchestration chat has', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const ws = await startWorkspaces(stack);
    closers.push(() => ws.close(), () => mac.close());
    const { spawner, started } = standInSpawner();
    const lead = await ws.machine({ project: '__global__', agent: 'claude', kind: 'orchestration', spawner });
    lead.start();
    await until(() => lead.host.connected, 5000, 'connected');
    expect((await workspaceOp(mac, lead.workspaceId, 'send', { chatId: 'c', text: 'plan it', askedBy: 'person' })).view).toBe('applied');
    await until(() => started.length === 1, 15_000, 'turn');
    const { argv, cwd } = started[0]!.spec;
    expect(argv[argv.indexOf('--tools') + 1]).toBe(ORCHESTRATION_BUILTIN_TOOLS);
    expect(ORCHESTRATION_BUILTIN_TOOLS.split(',')).toEqual(['WebSearch', 'WebFetch', 'TodoWrite', 'AskUserQuestion', 'ExitPlanMode']);
    expect(argv).toContain('--strict-mcp-config');
    expect(started[0]!.spec.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false');
    expect(cwd).toBe(lead.dir);
    expect(argv[argv.indexOf('--append-system-prompt') + 1]).toContain('no repository, no shell and no file tools');
    // Plan is off, so there is no present_plan to call.
    expect(await started[0]!.tools()).toEqual(['ask_user', 'present_artifact', 'present_schema', 'notify_orchestrator']);
    started[0]!.finish();
    await until(() => lead.host.store.chat('c')?.turns.at(-1)?.state === 'done', 15_000, 'the turn');

    expect((await workspaceOp(mac, lead.workspaceId, 'send', { chatId: 'c', text: 'plan it first', askedBy: 'person', planMode: true })).view).toBe('applied');
    await until(() => started.length === 2, 15_000, 'the Plan turn');
    expect(await started[1]!.tools()).toContain('present_plan');
    started[1]!.finish();

    // A repository's workspace keeps every tool it had.
    const work = await ws.machine({ project: '/a', agent: 'claude', spawner });
    work.start();
    await until(() => work.host.connected, 5000, 'connected');
    expect((await workspaceOp(mac, work.workspaceId, 'send', { chatId: 'w', text: 'build it', askedBy: 'person' })).view).toBe('applied');
    await until(() => started.length === 3, 15_000, 'the workspace turn');
    expect(started[2]!.spec.argv).not.toContain('--tools');
    expect(started[2]!.spec.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBeUndefined();
    started[2]!.finish();
  });

  it('releases nothing to a machine whose image does not run orchestration chats', async () => {
    stack = await startCloudStack();
    const ws = await startWorkspaces(stack);
    closers.push(() => ws.close());
    // Never said hello with the kind, as an older image would not.
    const old = await ws.machine({ project: '__global__', agent: 'claude', kind: 'orchestration' });
    const row = stack.host.machines.byWorkspace(old.workspaceId)!;
    const released = await ws.workspaces.releaseLaunchEnv(row, { workspaceId: row.workspaceId, chatId: 'c', harness: 'claude' }, 'launch1');
    expect(released).toEqual({ refused: expect.stringContaining('update your cloud') });
  });
});
