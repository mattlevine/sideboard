import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { permissionMode } from '../agents/types.js';
import { loadAppSettings, resolveNewThreadOptions, saveAppSettings } from '../store/app-settings.js';
import type { Autonomy } from '../types/thread.js';
import { createCloudWorkspace } from './client/client-flows.js';
import { createCloudFromDraft, createWorkspaceInCloud, setCloudWorkspaceCreator } from './cloud-create.js';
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

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cloud-mode-'));
    process.env.SIDEBOARD_APP_DATA = dir;
    sent.length = 0;
    setCloudWorkspaceCreator(async (_spec, opts) => {
      sent.push(opts.autonomy);
      return { ok: true, workspaceId: 'ws_x' };
    });
    settings();
  });
  afterEach(() => {
    setCloudWorkspaceCreator(null);
    if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prevData;
    rmSync(dir, { recursive: true, force: true });
  });

  /** Cloud preview on, with this default permission mode for new chats. */
  function settings(autonomy?: Autonomy): void {
    const s = loadAppSettings();
    saveAppSettings({ ...s, defaults: { ...s.defaults, autonomy }, advanced: { ...s.advanced, cloudWorkspacesPreview: true } });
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

  it('cannot be set by the caller of the agent method, and Plan mode is refused rather than dropped', async () => {
    expect(await createWorkspaceInCloud({ ...spec, autonomy: 'full' })).toMatchObject({ ok: false, reason: expect.stringMatching(/unexpected fields: autonomy/) });
    expect(await createCloudFromDraft({ prompt: 'p', planMode: true }, build)).toMatchObject({ ok: false, reason: expect.stringMatching(/Plan mode/) });
    expect(sent).toEqual([]);
  });
});

describe('the mode the cloud host boots a workspace with', { timeout: 30_000 }, () => {
  let stack: CloudStack;
  let p: Awaited<ReturnType<typeof startPool>>;
  afterEach(async () => {
    await p?.close();
    await stack?.close();
  });

  it('is the create’s; a create with none takes the newest one asked for; recovery keeps the workspace’s own', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    p = await startPool(stack, { boot: false });
    const bootOf = (workspaceId: string) => {
      const config = p.fly.machineConfig(stack.host.machines.byWorkspace(workspaceId)!.machineId!)!;
      return JSON.parse(config.files.find((f) => f.guestPath === WORKSPACE_PATHS.workspace)!.rawValue) as WorkspaceBoot;
    };
    const create = async (autonomy?: Autonomy) => {
      const made = await createCloudWorkspace(mac, { ...spec, ...(autonomy ? { autonomy } : {}) });
      expect(made.view).toBe('applied');
      await p.pool.stop(made.workspaceId!, 'test');
      return made.workspaceId!;
    };

    const asked = await create('default');
    expect(bootOf(asked).autonomy).toBe('default');
    expect(cloudPermissionMode(bootOf(asked))).toEqual(permissionMode({ autonomy: 'default', planMode: false, sourceType: 'branch' }));
    // An assistant’s create names no mode.
    expect(bootOf(await create()).autonomy).toBe('default');
    await new Promise((r) => setTimeout(r, 5));
    expect(bootOf(await create('full')).autonomy).toBe('full');

    const recovered = await p.pool.recreate(asked);
    expect(bootOf(recovered!.workspaceId).autonomy).toBe('default');
  });
});
