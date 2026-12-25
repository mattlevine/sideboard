import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { permissionMode } from '../agents/types.js';
import { loadAppSettings, resolveNewThreadOptions, saveAppSettings } from '../store/app-settings.js';
import type { Autonomy } from '../types/thread.js';
import { createCloudWorkspace, setMacDefaults } from './client/client-flows.js';
import { entryFor } from './cli/recover-adopt.js';
import { createCloudFromDraft, createWorkspaceInCloud, setCloudWorkspaceCreator } from './cloud-create.js';
import { approvedHost } from './testing/host-state.js';
import { adoptMachines, parseAdoptEnv } from './host/pool-adopt.js';
import { startCloudStack, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { startPool } from './testing/pool-stack.js';
import { cloudPermissionMode } from './workspace/harness-launch.js';
import { WORKSPACE_PATHS, type WorkspaceBoot } from './workspace/wire.js';

/**
 * A cloud chat runs with the permission mode the Mac would give the same chat
 * (docs/system/self-hosted-cloud.md §22.7, SL0): decided on the Mac, carried
 * with the create, written into the workspace's boot.
 */

const spec = { project: '/a', repo: 'o/r', branch: 'main', title: 'T', harness: 'claude' as const };

describe('the mode a create carries', () => {
  let dir = '';
  const prevData = process.env.SIDEBOARD_APP_DATA;
  const sent: (Autonomy | undefined)[] = [];
  const plan: (boolean | undefined)[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cloud-mode-'));
    process.env.SIDEBOARD_APP_DATA = dir;
    vi.stubEnv('SIDEBOARD_CLOUD_DIR', join(dir, 'cloud'));
    approvedHost();
    sent.length = 0;
    plan.length = 0;
    setCloudWorkspaceCreator(async (_spec, opts) => {
      sent.push(opts.autonomy);
      if (opts.planMode !== undefined) plan.push(opts.planMode);
      return { ok: true, workspaceId: 'ws_x' };
    });
    settings();
  });
  afterEach(() => {
    setCloudWorkspaceCreator(null);
    if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prevData;
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  /** This default permission mode for new chats. */
  function settings(autonomy?: Autonomy): void {
    const s = loadAppSettings();
    saveAppSettings({ ...s, defaults: { ...s.defaults, autonomy } });
  }
  const build = async () => ({ ok: true as const, spec });

  it.each([undefined, 'default', 'full'] as const)('is the one a new chat on this Mac gets when the default is %s', async (autonomy) => {
    settings(autonomy);
    await createWorkspaceInCloud(spec);
    await createCloudFromDraft({ prompt: 'p' }, build);
    const mac = resolveNewThreadOptions({ agent: 'claude' }).autonomy;
    expect(mac).toBe(autonomy ?? 'full');
    expect(sent).toEqual([mac, mac]);
  });

  it('is the draft’s when the New workspace dialog set one', async () => {
    settings('full');
    await createCloudFromDraft({ prompt: 'p', autonomy: 'default' }, build);
    expect(sent).toEqual(['default']);
  });

  it('cannot be set by the caller of the agent method, and Plan mode is never dropped', async () => {
    expect(await createWorkspaceInCloud({ ...spec, autonomy: 'full' })).toMatchObject({ ok: false, reason: expect.stringMatching(/unexpected fields: autonomy/) });
    // With no prompt there is no first message to carry it, so nothing is made.
    expect(await createCloudFromDraft({ planMode: true }, build)).toMatchObject({ ok: false, reason: expect.stringMatching(/Plan mode/) });
    expect(sent).toEqual([]);
    expect(await createCloudFromDraft({ prompt: 'p', planMode: true }, build)).toMatchObject({ ok: true });
    expect(plan).toEqual([true]);
  });
});

describe('the mode the cloud host boots a workspace with', { timeout: 60_000 }, () => {
  let stack: CloudStack;
  let p: Awaited<ReturnType<typeof startPool>>;
  afterEach(async () => {
    await p?.close();
    await stack?.close();
  });

  async function host() {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    p = await startPool(stack, { boot: false, limits: { maxCreatesPerHour: 60 } });
    const row = (workspaceId: string) => stack.host.machines.byWorkspace(workspaceId)!;
    const bootOf = (workspaceId: string) => {
      const config = p.fly.machineConfig(row(workspaceId).machineId!)!;
      return JSON.parse(config.files.find((f) => f.guestPath === WORKSPACE_PATHS.workspace)!.rawValue) as WorkspaceBoot;
    };
    /** A device's create names a mode; an assistant connector's does not. */
    const create = async (project: string, autonomy?: Autonomy) => {
      const made = await createCloudWorkspace(mac, { ...spec, project, ...(autonomy ? { autonomy } : {}) });
      expect(made.view).toBe('applied');
      await p.pool.stop(made.workspaceId!, 'test');
      await new Promise((r) => setTimeout(r, 5));
      return made.workspaceId!;
    };
    const macDefault = async (autonomy: Autonomy) => expect((await setMacDefaults(mac, { autonomy })).view).toBe('applied');
    return { row, bootOf, create, macDefault };
  }

  it('is the create’s; one with none takes this Mac’s default, which no other create’s choice changes', async () => {
    const { row, bootOf, create, macDefault } = await host();
    // Before the Mac has said: Default permissions, never more.
    const early = await create('/a');
    expect([bootOf(early).autonomy, row(early).autonomy]).toEqual(['default', 'default']);
    await macDefault('default');
    const asked = await create('/a', 'full');
    expect(bootOf(asked).autonomy).toBe('full');
    const assistant = await create('/a');
    expect([bootOf(assistant).autonomy, row(assistant).autonomy]).toEqual(['default', 'default']);
    expect(cloudPermissionMode(bootOf(assistant))).toEqual(permissionMode({ autonomy: 'default', planMode: false, sourceType: 'branch' }));
    await macDefault('full');
    await create('/a', 'default');
    expect(bootOf(await create('/a')).autonomy).toBe('full');
  });

  it('is stored when the workspace is made and kept through its recovery, whatever the default is by then', async () => {
    const { bootOf, create, macDefault } = await host();
    await macDefault('default');
    const narrow = await create('/a');
    await macDefault('full');
    const wide = await create('/c');
    expect(bootOf((await p.pool.recreate(narrow))!.workspaceId).autonomy).toBe('default');
    await macDefault('default');
    expect(bootOf((await p.pool.recreate(wide))!.workspaceId).autonomy).toBe('full');
  });

  it('survives a rebuilt host: the machine’s labels carry it to the adopted row', async () => {
    const { row, bootOf, create } = await host();
    const workspaceId = await create('/a', 'default');
    const machine = (await p.fly.getMachine(p.app, row(workspaceId).machineId!))!;
    const { entry } = await entryFor(p.fly, p.app, machine, 'person');
    stack.host.machines.remove(workspaceId);
    const list = parseAdoptEnv(JSON.stringify({ result: 'unavailable', bundleHash: 'h', machines: [entry] }));
    await adoptMachines(p.pool, list);
    expect(row(workspaceId).autonomy).toBe('default');
    expect(bootOf((await p.pool.recreate(workspaceId))!.workspaceId).autonomy).toBe('default');
  });
});
